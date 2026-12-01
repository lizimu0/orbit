import {
  downgradeExpiredTrials,
  generateInvoice,
  lastMonthStart,
  listBillableTenants,
  purgeByRetention,
} from '@orbit/db';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';
import { getStorage } from './document-ingest.js';

/**
 * 月度出账任务（薄遍历层）。
 *
 * 真正生成账单的逻辑在 @orbit/db 的 generateInvoice()：
 *   api 的手工出账接口也要用同一份实现，放在 worker 里会导致跨应用依赖。
 *
 * 这里只负责两件事：
 *   1. 遍历所有活跃租户（必须 bypass RLS：没有单一租户上下文）
 *   2. 单个租户失败时继续处理其他租户，最后统一抛出以便重试
 */

export interface BillingRunJob {
  /** 指定周期（缺省为上一个月） */
  periodStartIso?: string;
  /** 只处理某个租户（调试用） */
  tenantId?: string;
  /** 干跑：只计算不写库（核对金额用） */
  dryRun?: boolean;
  /**
   * 只做试用到期降级，**跳过出账**。
   *
   * 每日调度（`daily-trial-expiry`）用它：试用到期是任意日期发生的，
   * 每天都要处理；但出账只在每月 1 号跑一次。
   * 若每日任务也走出账流程，会变成"每天给所有租户算一遍账"——
   * 幂等（同周期已有账单跳过）能防重复写入，但白跑一遍重 SQL 没意义。
   */
  onlyTrialExpiry?: boolean;
}

/** 结构化日志的最小接口（pino child logger 的子集） */
interface RunLogger {
  info: (obj: object, msg?: string) => void;
  warn: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
  debug: (obj: object, msg?: string) => void;
}

/** 试用到期降级；失败不阻断出账（两者是独立的账务动作） */
async function downgradeExpiredTrialsStep(
  dryRun: boolean | undefined,
  log: RunLogger,
): Promise<void> {
  try {
    const expiry = await downgradeExpiredTrials(new Date(), dryRun === true);
    if (expiry.downgraded > 0) {
      log.warn(
        { downgraded: expiry.downgraded, dryRun },
        '试用到期降级到 FREE（不清空数据，仅限制增量）',
      );
    }
  } catch (error) {
    /**
     * 降级失败**不阻断出账** —— 两者是独立的账务动作。
     * 阻断会让所有客户的账单都出不来，代价远大于"试用户晚一天降级"。
     */
    log.error(
      { err: error instanceof Error ? error.message : String(error) },
      '试用到期降级失败，继续出账',
    );
  }
}

/** 按套餐 retentionDays 清理过期文档和会话（每日试用任务顺手做） */
async function purgeExpiredContentStep(dryRun: boolean | undefined, log: RunLogger): Promise<void> {
  try {
    const purged = await purgeByRetention(new Date(), dryRun === true);
    if (!dryRun) {
      for (const key of purged.storageKeys) {
        await getStorage()
          .delete(key)
          .catch((error: unknown) => {
            log.warn(
              { key, err: error instanceof Error ? error.message : String(error) },
              '保留期清理时删除对象失败（数据库记录已删）',
            );
          });
      }
    }
    if (purged.skippedInGrace > 0) {
      log.info(
        { skippedInGrace: purged.skippedInGrace },
        '这些租户刚降级到 FREE，处于降级保护窗口，本次跳过保留期清理',
      );
    }
    if (purged.documents > 0 || purged.conversations > 0) {
      log.info(
        {
          documents: purged.documents,
          conversations: purged.conversations,
          dryRun: dryRun === true,
        },
        '已按套餐保留期清理过期内容',
      );
    }
  } catch (error) {
    log.error(
      { err: error instanceof Error ? error.message : String(error) },
      '保留期清理失败（不影响试用降级）',
    );
  }
}

export async function billingRunProcessor(job: Job<BillingRunJob>): Promise<void> {
  const log = logger.child({ jobId: job.id });
  const periodStart = job.data.periodStartIso
    ? new Date(job.data.periodStartIso)
    : lastMonthStart();

  log.info({ periodStart: periodStart.toISOString(), dryRun: job.data.dryRun }, 'billing-run 开始');

  /**
   * ⚠️ **先处理试用到期降级，再出账（第十四轮）。**
   *
   *   顺序不能反：`generateInvoice` 按订阅的当前档位算钱。
   *   若先出账后降级，过期试用的租户会被按试用档位出账，
   *   而它其实已经该按 FREE 算了。
   *
   *   幂等：只处理 `TRIALING` 且 `currentPeriodEnd <= now` 的行，
   *   重复执行时它们已是 ACTIVE，条件不再命中。
   */
  await downgradeExpiredTrialsStep(job.data.dryRun, log);

  // 每日试用到期的任务到此为止：它不该跑出账（那是每月 1 号的事）。
  // 同一天顺手按套餐 retentionDays 清理过期文档和会话。
  if (job.data.onlyTrialExpiry === true) {
    await purgeExpiredContentStep(job.data.dryRun, log);
    log.info('本次仅处理试用到期降级与保留期清理，跳过出账');
    return;
  }

  const all = await listBillableTenants();
  const tenants = job.data.tenantId ? all.filter((tenant) => tenant.id === job.data.tenantId) : all;

  log.info({ tenants: tenants.length, filtered: all.length !== tenants.length }, '待出账租户');

  let created = 0;
  let skipped = 0;
  const failures: Array<{ tenantId: string; error: string }> = [];

  for (const tenant of tenants) {
    try {
      const result = await generateInvoice({
        tenantId: tenant.id,
        periodStart,
        ...(job.data.dryRun ? { dryRun: true } : {}),
      });

      if (result.created) {
        created += 1;
        log.info(
          { tenantId: tenant.id, invoice: result.number, total: result.totalUsd },
          '账单已生成',
        );
      } else {
        skipped += 1;
        log.debug({ tenantId: tenant.id, reason: result.reason }, '跳过');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ tenantId: tenant.id, error: message });
      // 单个租户失败不中断整批：否则一个坏数据会让所有客户都收不到账单
      log.error({ tenantId: tenant.id, err: message }, '该租户出账失败，继续下一个');
    }
  }

  log.info({ created, skipped, failed: failures.length }, 'billing-run 结束');

  // 有失败就抛出，让 BullMQ 重试。
  // 幂等（同周期已有账单则跳过）保证重试不会重复出账。
  if (failures.length > 0) {
    throw new Error(
      `有 ${failures.length} 个租户出账失败：${failures
        .slice(0, 3)
        .map((f) => `${f.tenantId}(${f.error.slice(0, 50)})`)
        .join('; ')}`,
    );
  }
}
