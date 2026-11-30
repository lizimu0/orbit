import { type TenantTx, withBypass } from './tenant-context.js';

/**
 * 按套餐 `retentionDays` 清理过期的文档和会话。
 *
 * ── 删什么、不删什么 ──
 *
 *   删：超过保留期的 documents（chunks 随外键级联）和 conversations
 *   （messages 级联，runs 的 conversationId 被置空）。
 *
 *   不删：usage_events、invoices、audit_logs。
 *   前两者是账单依据，审计日志是合规记录。保留期管的是用户内容，不是账。
 *
 * ── -1 ──
 *
 *   与其他限额一样，负数表示不限制。ENTERPRISE 默认 -1，跳过。
 *
 * ── 事务粒度：每租户一个 ──
 *
 *   见 `purgeByRetention()` 里的说明：加行锁必须配小事务，
 *   否则清理几千个租户会把所有升级请求阻塞数分钟。
 */

const DEFAULT_RETENTION_DAYS: Record<string, number> = {
  FREE: 7,
  PRO: 90,
  TEAM: 365,
  ENTERPRISE: -1,
};

/**
 * 降级保护窗口（天）。
 *
 * ⚠️ **这是 P1 缺陷的修复核心。**
 *
 *   降级与清理跑在**同一个任务**里（`billing-run.ts` 的 onlyTrialExpiry 分支）：
 *   先 `downgradeExpiredTrials()` 把试用租户改成 FREE，
 *   紧接着 `purgeByRetention()` 按 **FREE 的 7 天**保留期删文档和会话。
 *
 *   试用期通常是 14 天，而 FREE 只保留 7 天 ——
 *   于是**降级当天就把试用用户 7 天前的全部内容删光**，
 *   而客服口径是"降级不清空数据，只是限制增量"。
 *   用户第二天登录发现知识库空空如也，且没有任何通知。
 *
 *   修复：降级后的 N 天内不做保留期清理，给用户一个"看到降级提示 →
 *   付款升级"或"自己导出内容"的窗口。窗口过后才按 FREE 的策略正常清理。
 */
const DOWNGRADE_GRACE_DAYS = 7;

/** 降级保护窗口的截止时刻（now - GRACE_DAYS） */
function graceCutoff(now: Date): Date {
  return new Date(now.getTime() - DOWNGRADE_GRACE_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * 该订阅此刻是否处于「降级保护窗口」。
 *
 * ⚠️ **必须同时判断档位仍是 FREE。**
 *
 *   只判断 `downgradedAt` 会出两种错：
 *     1. 刚升级回付费档的租户仍被当成"刚降级"而跳过清理
 *        （PRO 的 90 天策略没被执行，存储无限增长）
 *     2. 字段语义被永久污染：`downgradedAt` 永不清空，
 *        以后任何依赖它的判断都不可信
 *
 *   一旦升级，保护窗口立即失效 —— 这是正确语义：
 *   保护的是"降级后无路可走"的处境，用户已经付钱了就不需要这个缓冲。
 */
function inDowngradeGrace(planTier: string, downgradedAt: Date | null, graceSince: Date): boolean {
  if (planTier !== 'FREE') return false;
  if (downgradedAt === null) return false;
  return downgradedAt > graceSince;
}

function retentionDays(limits: unknown, tier: string): number {
  const raw = (limits as { retentionDays?: unknown } | null)?.retentionDays;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return DEFAULT_RETENTION_DAYS[tier] ?? DEFAULT_RETENTION_DAYS.FREE ?? 7;
}

export interface RetentionPurgeResult {
  documents: number;
  conversations: number;
  /** 调用方负责删对象存储里的这些 key。干跑时也返回，但不删库。 */
  storageKeys: string[];
  /** 处于降级保护窗口、本次被跳过清理的租户数 */
  skippedInGrace: number;
}

/** 单个租户的处理结果（用于在事务外聚合） */
type TenantOutcome =
  | { kind: 'gone' }
  | { kind: 'grace' }
  | { kind: 'unlimited' }
  | {
      kind: 'purged';
      docs: Array<{ id: string; storageKey: string | null }>;
      conversationCount: number;
    };

export async function purgeByRetention(
  now: Date = new Date(),
  dryRun = false,
): Promise<RetentionPurgeResult> {
  /**
   * 第一段：只读候选清单与套餐限额（**不需要** bypass 事务，
   * 但表上有 RLS，所以仍走 bypass —— 这是跨租户运维任务）。
   */
  const { candidates, limitsByTier } = await withBypass(async (tx) => {
    const subs = await tx.subscription.findMany({
      select: { tenantId: true },
    });
    const plans = await tx.plan.findMany({ select: { tier: true, limits: true } });
    return {
      candidates: subs,
      limitsByTier: new Map<string, unknown>(
        plans.map((plan) => [String(plan.tier), plan.limits] as const),
      ),
    };
  });

  let documents = 0;
  let conversations = 0;
  const storageKeys: string[] = [];
  let skippedInGrace = 0;
  const graceSince = graceCutoff(now);

  for (const candidate of candidates) {
    /**
     * ⚠️ **每租户一个独立事务 —— 行锁只持有该租户的处理时长（复审 P1）。**
     *
     *   为什么不能沿用"整轮一个大事务"：
     *     一旦在循环里 `FOR UPDATE`，锁会一直持有到**整个清理结束**。
     *     清理几千个租户要几十秒到数分钟，这期间**所有**租户的
     *     升级/降级请求（`subscription.update`）都在等锁。
     *     为了修一个概率极低的误删，换来可确定的服务不可用，不划算。
     *
     *   拆成每租户一个事务后，锁在单个租户处理完就释放。
     *   代价是失去"整轮原子性"—— 但清理本就不需要：
     *   中途失败时已处理的租户是干净完成的，未处理的下一轮再来，天然幂等。
     */
    const outcome = await withBypass<TenantOutcome>(async (tx) => {
      const current = await readLocked(tx, candidate.tenantId);
      if (!current) return { kind: 'gone' };

      if (inDowngradeGrace(current.planTier, current.downgradedAt, graceSince)) {
        return { kind: 'grace' };
      }

      const days = retentionDays(limitsByTier.get(current.planTier), current.planTier);
      // 负数 = 不限保留期
      if (days < 0) return { kind: 'unlimited' };

      const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

      const expiredDocs = await tx.document.findMany({
        where: { tenantId: candidate.tenantId, createdAt: { lt: cutoff } },
        select: { id: true, storageKey: true },
      });

      // 会话行创建后不会再被 update，不能用 updatedAt。
      // 保留「创建已过期、且没有更新的消息」的会话；还在聊的不删。
      const staleConversations = {
        tenantId: candidate.tenantId,
        createdAt: { lt: cutoff },
        messages: { none: { createdAt: { gte: cutoff } } },
      };
      const expiredConversations = await tx.conversation.count({ where: staleConversations });

      // 干跑只统计不删
      if (dryRun) {
        return { kind: 'purged', docs: expiredDocs, conversationCount: expiredConversations };
      }

      if (expiredDocs.length > 0) {
        await tx.document.deleteMany({ where: { id: { in: expiredDocs.map((d) => d.id) } } });
      }
      if (expiredConversations > 0) {
        await tx.conversation.deleteMany({ where: staleConversations });
      }

      return { kind: 'purged', docs: expiredDocs, conversationCount: expiredConversations };
    });

    if (outcome.kind === 'grace') {
      skippedInGrace += 1;
    } else if (outcome.kind === 'purged') {
      documents += outcome.docs.length;
      conversations += outcome.conversationCount;
      for (const doc of outcome.docs) {
        if (doc.storageKey) storageKeys.push(doc.storageKey);
      }
    }
  }

  return { documents, conversations, storageKeys, skippedInGrace };
}

/**
 * 在**已加行锁**的前提下读订阅档位。
 *
 * ⚠️ **`findUnique` 不加锁** —— MVCC 下普通 SELECT 读快照、不阻塞写入。
 *   必须显式 `FOR UPDATE`，否则"读档位 → 算 cutoff → 删数据"整个序列
 *   仍然暴露在 TOCTOU 之下：
 *
 *     t1  读订阅 → FREE → cutoff = now - 7d
 *     t2  （并发）用户付款升级 → PRO 提交
 *     t3  按 FREE 的 cutoff 删除 → **误删 PRO 该保留的 18 天前文档**
 *
 *   隔离验证复现过这条。锁住之后，t2 的升级会等本次清理结束，
 *   读到的档位在整个删除期间不会变。
 */
async function readLocked(
  tx: TenantTx,
  tenantId: string,
): Promise<{ planTier: string; downgradedAt: Date | null } | null> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM subscriptions WHERE tenant_id = ${tenantId} FOR UPDATE
  `;
  if (locked.length === 0) return null;

  const row = await tx.subscription.findUnique({
    where: { tenantId },
    select: { planTier: true, downgradedAt: true },
  });
  return row ?? null;
}
