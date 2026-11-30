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

/**
 * 该订阅此刻是否处于「降级保护窗口」。
 *
 * ⚠️ **必须同时判断档位仍是 FREE（复审 P1）。**
 *
 *   第一版只判断 `downgradedAt` 是否在窗口内：
 *
 *     if (downgradedAt > graceSince) skip;
 *
 *   但 `downgradedAt` **永远不会被清空**（只有降级时写入）。
 *   于是出现两种错误：
 *
 *     1. **刚升级回付费档的租户被误删数据（真正的危险）**
 *        降级 → `downgradedAt = T`，7 天后窗口过期，
 *        租户早就升级成 PRO（保留 90 天），但这里按 **PRO 的 90 天** 算 cutoff
 *        并删除 90 天前的文档 —— 而那个租户在降级前是 FREE，
 *        它的内容本来只有 7 天的"存活记录"，升级后用户预期是"我的东西都在"。
 *        更直接的问题是：`downgradedAt` 的语义已被污染，
 *        任何依赖它的判断都不再可信。
 *
 *     2. 升级后 7 天内的租户被**跳过**清理（方向上"安全"，但同样错误：
 *        PRO 的 90 天策略没被执行，存储无限增长）。
 *
 *   修复：窗口只在「档位仍是 FREE」时生效。一旦升级，保护窗口立即失效 ——
 *   这是正确语义：保护的是"降级后无路可走"的处境，
 *   用户已经付钱了就不需要这个缓冲。
 *
 *   配合 `subscription-lifecycle.ts` 在升级时把 `downgradedAt` 置 null，
 *   双重保证（即使某条路径漏了清空，这里也不会误判）。
 */
function inDowngradeGrace(planTier: string, downgradedAt: Date | null, graceSince: Date): boolean {
  if (planTier !== 'FREE') return false;
  if (downgradedAt === null) return false;
  return downgradedAt > graceSince;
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
     *
     *   ⚠️ 判断条件见 `inDowngradeGrace()`：**必须同时确认档位仍是 FREE**。
     *      只判断 `downgradedAt` 会误伤刚升级回付费档的租户（复审 P1）。
     */
    const graceSince = graceCutoff(now);

    for (const candidate of subscriptions) {
      /**
       * ⚠️ **必须重读当前档位，不能用手里的快照（复审 P1）。**
       *
       *   `subscriptions` 是在事务开头一次性 `findMany` 出来的**快照**。
       *   但清理是逐租户的，一个来回要几百毫秒 —— 期间用户完全可能：
       *
       *     · 从 FREE 付款升级到 PRO（保留期 7 天 → 90 天）
       *     · 从 PRO 降级到 FREE（90 天 → 7 天）
       *
       *   用快照算 cutoff 的后果是**按错误的保留期删数据**：
       *     快照说 FREE(7 天)、实际已是 PRO(90 天)
       *     → 把用户刚付费保住的 30 天旧文档删了
       *     这是不可逆的数据丢失，而用户刚付过钱。
       *
       *   而且这个任务每小时跑一次，降级与清理在同一轮里：
       *   上一轮 `downgradeExpiredTrials()` 刚改完档位，本轮快照才刚读到 ——
       *   一旦有人在这两步之间完成升级，这里就会用降级后的 FREE 去删。
       *
       *   重读成本是每租户一次索引查询（主键），可忽略；
       *   换来的是"删之前看到的一定是此刻的真实档位"。
       */
      const current = await tx.subscription.findUnique({
        where: { tenantId: candidate.tenantId },
        select: { planTier: true, downgradedAt: true },
      });
      if (!current) continue; // 期间被删除

      if (inDowngradeGrace(current.planTier, current.downgradedAt, graceSince)) {
        skippedInGrace += 1;
        continue;
      }

      const days = retentionDays(limitsByTier.get(current.planTier), current.planTier);
      if (days < 0) continue;
      const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

      const expiredDocs = await tx.document.findMany({
        where: { tenantId: candidate.tenantId, createdAt: { lt: cutoff } },
        select: { id: true, storageKey: true },
      });
      documents += expiredDocs.length;
      for (const doc of expiredDocs) {
        if (doc.storageKey) storageKeys.push(doc.storageKey);
      }

      // 会话行创建后不会再被 update，不能用 updatedAt。
      // 保留「创建已过期、且没有更新的消息」的会话；还在聊的不删。
      const staleConversations = {
        tenantId: candidate.tenantId,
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
