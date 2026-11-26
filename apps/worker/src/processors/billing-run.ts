import { generateInvoice, lastMonthStart, listBillableTenants } from '@orbit/db';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';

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
}

export async function billingRunProcessor(job: Job<BillingRunJob>): Promise<void> {
  const log = logger.child({ jobId: job.id });
  const periodStart = job.data.periodStartIso
    ? new Date(job.data.periodStartIso)
    : lastMonthStart();

  log.info({ periodStart: periodStart.toISOString(), dryRun: job.data.dryRun }, 'billing-run 开始');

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
