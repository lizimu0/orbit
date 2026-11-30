import { withBypass } from './tenant-context.js';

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
 *
 *   为什么不干脆给新降级用户更长的保留期：那会让 FREE 的 retentionDays
 *   失去意义，且与升级后 PRO 保留期（90 天）的对比关系变得混乱。
 *   保护窗口只做"缓冲"，不改变长期策略。
 */
const DOWNGRADE_GRACE_DAYS = 7;

/** 降级保护窗口的截止时刻（now - GRACE_DAYS） */
function graceCutoff(now: Date): Date {
  return new Date(now.getTime() - DOWNGRADE_GRACE_DAYS * 24 * 60 * 60 * 1000);
}

export interface RetentionPurgeResult {
  documents: number;
  conversations: number;
  /** 调用方负责删对象存储里的这些 key。干跑时也返回，但不删库。 */
  storageKeys: string[];
  /** 处于降级保护窗口、本次被跳过清理的租户数 */
  skippedInGrace: number;
}

function retentionDays(limits: unknown, tier: string): number {
  const raw = (limits as { retentionDays?: unknown } | null)?.retentionDays;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return DEFAULT_RETENTION_DAYS[tier] ?? DEFAULT_RETENTION_DAYS.FREE ?? 7;
}

export async function purgeByRetention(
  now: Date = new Date(),
  dryRun = false,
): Promise<RetentionPurgeResult> {
  return withBypass(async (tx) => {
    const subscriptions = await tx.subscription.findMany({
      select: { tenantId: true, planTier: true, downgradedAt: true },
    });
    const plans = await tx.plan.findMany({ select: { tier: true, limits: true } });
    const limitsByTier = new Map(plans.map((plan) => [plan.tier, plan.limits]));

    let documents = 0;
    let conversations = 0;
    const storageKeys: string[] = [];
    let skippedInGrace = 0;

    /**
     * ⚠️ **刚降级的租户必须跳过（P1）。**
     *
     *   降级与清理在同一任务里相邻执行：先降成 FREE，再按 FREE 的 7 天保留期删。
     *   试用期通常 14 天 → 降级当天就把 7 天前的试用内容全删了，
     *   而客服承诺是"降级不清空数据"。
     *
     *   保护窗口内不清理，让用户有机会升级回来或导出内容。
     *   干跑（dryRun）同样跳过 —— 否则核对报告会显示一堆"即将删除"的误导数字。
     */
    const graceSince = graceCutoff(now);

    for (const subscription of subscriptions) {
      if (subscription.downgradedAt && subscription.downgradedAt > graceSince) {
        skippedInGrace += 1;
        continue;
      }

      const days = retentionDays(limitsByTier.get(subscription.planTier), subscription.planTier);
      if (days < 0) continue;
      const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

      const expiredDocs = await tx.document.findMany({
        where: { tenantId: subscription.tenantId, createdAt: { lt: cutoff } },
        select: { id: true, storageKey: true },
      });
      documents += expiredDocs.length;
      for (const doc of expiredDocs) {
        if (doc.storageKey) storageKeys.push(doc.storageKey);
      }

      // 会话行创建后不会再被 update，不能用 updatedAt。
      // 保留「创建已过期、且没有更新的消息」的会话；还在聊的不删。
      const staleConversations = {
        tenantId: subscription.tenantId,
        createdAt: { lt: cutoff },
        messages: { none: { createdAt: { gte: cutoff } } },
      };
      const expiredConversations = await tx.conversation.count({ where: staleConversations });
      conversations += expiredConversations;

      if (dryRun || (expiredDocs.length === 0 && expiredConversations === 0)) continue;

      if (expiredDocs.length > 0) {
        await tx.document.deleteMany({
          where: { id: { in: expiredDocs.map((doc) => doc.id) } },
        });
      }
      if (expiredConversations > 0) {
        await tx.conversation.deleteMany({ where: staleConversations });
      }
    }

    return { documents, conversations, storageKeys, skippedInGrace };
  });
}
