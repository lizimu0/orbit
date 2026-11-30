import { withBypass } from './tenant-context.js';

/**
 * 订阅生命周期：试用到期降级。
 *
 * ── 为什么需要这个（第十四轮）──
 *
 *   注册与新建租户都写 `status: 'TRIALING'`，注释说"14 天后由 billing 任务
 *   转 ACTIVE" —— 但**全仓库没有任何任务做这件事**，而月租只在
 *   `status === 'ACTIVE'` 时收取（见 billing-invoice.ts）。
 *
 *   后果：
 *     · 自助注册的租户永远停在 TRIALING → **永远不收月租**
 *     · 试用期没有任何"到期"的语义，能一直用下去
 *
 * ── 降级语义（产品决策，已确认）──
 *
 *   试用到期后**降级到 FREE，不清空数据**：
 *     · `planTier` → FREE
 *     · `status`   → ACTIVE（FREE 是一个有效的长期档位，不是"试用中"）
 *     · 已有项目/知识库/成员**全部保留** —— 只是超出 FREE 限额
 *       的部分不能再新增（配额检查会拦）
 *
 *   为什么不是"停服"或"删除数据"：
 *     · 停服会让用户在没有任何预警的情况下丢失访问，是恶性体验
 *     · 删数据不可逆，且没有法律依据
 *     · 降级到免费档是行业通行做法，用户也能随时升级回来
 *
 * ── 幂等 ──
 *
 *   只处理 `status = 'TRIALING'` 且 `currentPeriodEnd <= now` 的行。
 *   重复执行时那些行已是 ACTIVE，条件不再命中 —— 天然幂等。
 *
 * ⚠️ 这里**不处理 PAST_DUE**：那是"已订阅但扣款失败"，
 *    与"从未付款的试用"是两种语义，混在一起会让催款逻辑失效。
 */

export interface TrialExpiryResult {
  /** 被降级的租户数 */
  downgraded: number;
  /** 逐条明细（便于日志与手工核对） */
  details: Array<{ tenantId: string; fromTier: string; periodEnd: string }>;
}

/**
 * 把所有已过期的试用订阅降级到 FREE。
 *
 * @param now 判定时刻（测试注入用；生产用当前时间）
 * @param dryRun 只统计不写入（核对用）
 */
export async function downgradeExpiredTrials(
  now: Date = new Date(),
  dryRun = false,
): Promise<TrialExpiryResult> {
  /**
   * 必须 bypass RLS：这是**跨租户**的维护任务，没有单一租户上下文。
   * 与 `listBillableTenants()` 同类。
   */
  return withBypass(async (tx) => {
    /**
     * 先查出候选，再逐条更新 —— 而不是一条 `UPDATE ... WHERE`。
     *
     * 为什么：需要**记录每个租户降级前是什么档位**，
     * 否则日志里只有"改了 N 行"，出问题时无从追溯。
     * 试用租户数量在触发窗口内很小（到期是分散的），逐条可接受。
     */
    const candidates = await tx.subscription.findMany({
      where: {
        status: 'TRIALING',
        currentPeriodEnd: { lte: now },
      },
      select: { tenantId: true, planTier: true, currentPeriodEnd: true },
    });

    if (candidates.length === 0) {
      return { downgraded: 0, details: [] };
    }

    // db 包没有引入 pino（它是纯数据层，不应依赖日志库）—— 用 console，
    // 由 worker 的日志采集统一收走
    console.warn(
      `[billing] 发现 ${candidates.length} 个已过期试用订阅` +
        `${dryRun ? '（干跑）' : ''}，降级到 FREE`,
    );

    const details: TrialExpiryResult['details'] = [];

    for (const candidate of candidates) {
      if (!dryRun) {
        /**
         * ⚠️ **必须是条件更新，不能按 tenantId 无条件写（P1）。**
         *
         *   早期是 `update({ where: { tenantId }, data: { planTier: 'FREE', ... } })`。
         *   问题在于「读候选」与「写降级」之间隔着一次网络往返，
         *   这期间用户完全可能：
         *
         *     · 付款升级到 PRO（订阅行变成 ACTIVE / planTier=PRO）
         *     · 在 Fixtures/测试里被人工改档
         *
         *   无条件写会把**刚付过钱的升级**覆盖回 FREE ——
         *   用户扣了款、档位却是 FREE，且没有任何报错。
         *   更糟的是下一轮 `currentPeriodEnd` 仍是旧的，可能反复触发。
         *
         *   `updateMany` + 完整条件（仍是 TRIALING、仍已到期）等价于
         *   一次 compare-and-swap：只有「此刻状态确实该降级」才写入。
         *   count 为 0 说明期间状态已变（升级/续费/别处处理）——
         *   此时不该记成"已降级"，更不该改租户表。
         */
        const applied = await tx.subscription.updateMany({
          where: {
            tenantId: candidate.tenantId,
            status: 'TRIALING',
            currentPeriodEnd: { lte: now },
            // 档位也必须还是读到的那个：被改成 PRO 就不能再当成过期试用
            planTier: candidate.planTier,
          },
          data: {
            planTier: 'FREE',
            /**
             * status 设为 ACTIVE 而不是 CANCELED：
             * 用户仍然是一个有效的 FREE 用户，能正常登录使用。
             * CANCELED 会被其他逻辑当作"已流失"，语义不对。
             */
            status: 'ACTIVE',
            cancelAtPeriodEnd: false,
            /**
             * 记录降级时刻 —— 保留期清理据此开保护窗口。
             * 见 `retention.ts` 的 DOWNGRADE_GRACE_DAYS：
             * 没有这个时间点，降级当天就会按 FREE 的 7 天保留期删光试用内容。
             */
            downgradedAt: now,
          },
        });

        if (applied.count === 0) {
          // 期间被升级/续费/其他进程处理了 —— 跳过，不覆盖
          console.warn(
            `[billing] 租户 ${candidate.tenantId} 的订阅在降级时已变化（可能刚升级/续费），跳过`,
          );
          continue;
        }

        /**
         * 租户表的 plan_tier 也要同步。
         *
         * ⚠️ 两处存储是历史遗留（tenants.plan_tier 是冗余列）。
         *    `billing-invoice.ts` 读取时用 `COALESCE(s.plan_tier, t.plan_tier)`，
         *    以订阅为准 —— 但不更新租户列会让管理端列表显示旧档位。
         *
         * 同样带上条件：只在它仍是候选档位时才改，避免覆盖同期升级写下的 PRO。
         */
        await tx.tenant.updateMany({
          where: { id: candidate.tenantId, planTier: candidate.planTier as never },
          data: { planTier: 'FREE' },
        });
      }

      details.push({
        tenantId: candidate.tenantId,
        fromTier: candidate.planTier,
        periodEnd: candidate.currentPeriodEnd.toISOString(),
      });
    }

    console.warn(
      dryRun
        ? `[billing] 试用到期降级（干跑，未写入）：${details.length} 个`
        : `[billing] 试用到期降级完成：${details.length} 个`,
    );

    return { downgraded: details.length, details };
  });
}
