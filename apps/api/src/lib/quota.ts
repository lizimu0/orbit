import { PLAN_TIERS, type PlanTierName } from '@orbit/config';
import { withTenant } from '@orbit/db';
import { AppError } from './errors.js';

/**
 * 配额校验。
 *
 * 设计取舍（详见 docs/05-billing-and-metering.md）：
 *
 * 1. **读 usage_daily 汇总表**，不扫 usage_events 事实表。
 *    事实表按天增长，SUM 会随数据量线性变慢；汇总表是「租户×项目×类型×天」，
 *    命中索引后是常数级。
 *
 * 2. **预扣用内存而非 Redis（当前阶段）**：
 *    汇总表有最多 1 小时延迟，并发请求可能集体超额。
 *    完整方案是 Redis 原子预扣（M4 后续），当前先用「汇总 + 单次上限」近似：
 *    因为每次对话的 token 量有 maxTokens 上限，单次超额幅度可控。
 *
 * 3. **超限返回 402 而不是 429**：
 *    402 表示「需要付费/升级」，429 表示「太快了」。两者对客户的动作引导完全不同
 *    （前者去升级，后者去等一会）。
 */

/** 配额耗尽时的错误码，前端据此引导升级 */
export const QUOTA_EXCEEDED_CODE = 'QUOTA_EXCEEDED';

export interface QuotaLimits {
  llmTokensPerMonth: number;
  runsPerMonth: number;
  /** -1 或负数表示不限 */
  projects: number;
  kbBytes: number;
}

/** 套餐默认限额（与 prisma/sql/04_plans.sql 保持一致，作为无订阅记录时的兜底） */
const DEFAULT_LIMITS: Record<PlanTierName, QuotaLimits> = {
  FREE: { llmTokensPerMonth: 200_000, runsPerMonth: 500, projects: 1, kbBytes: 52_428_800 },
  PRO: {
    llmTokensPerMonth: 10_000_000,
    runsPerMonth: 50_000,
    projects: 10,
    kbBytes: 5_368_709_120,
  },
  TEAM: {
    llmTokensPerMonth: 100_000_000,
    runsPerMonth: 500_000,
    projects: 100,
    kbBytes: 53_687_091_200,
  },
  ENTERPRISE: { llmTokensPerMonth: -1, runsPerMonth: -1, projects: -1, kbBytes: -1 },
};

/**
 * 把数据库里的 plans.limits（任意 JSON）规整为 QuotaLimits。
 *
 * 为什么需要这层：
 *   - limits 是 JSONB，写入方可能是管理端表单、SQL 手工修改、或历史版本
 *   - 字段可能缺失、类型可能是字符串、可能是 null
 *   - 直接 `as QuotaLimits` 会让 `undefined` 流进比较逻辑，
 *     表现为「配额永远不超」（undefined > x 为 false）—— 静默失效
 *
 * 规则：
 *   - 只接受有限数字；缺失/非法时用回落值
 *   - 保留 -1（表示无限）语义
 *   - 负值（除 -1）按 0 处理，避免脏数据造出「负配额」
 */
function normalizePlanLimits(raw: unknown, fallback: QuotaLimits): QuotaLimits {
  if (!raw || typeof raw !== 'object') return fallback;

  const source = raw as Record<string, unknown>;

  const pick = (key: keyof QuotaLimits): number => {
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback[key];
    if (value === -1) return -1; // 无限
    return Math.max(0, value);
  };

  return {
    llmTokensPerMonth: pick('llmTokensPerMonth'),
    runsPerMonth: pick('runsPerMonth'),
    projects: pick('projects'),
    kbBytes: pick('kbBytes'),
  };
}

export interface UsageSnapshot {
  periodStart: Date;
  periodEnd: Date;
  /** 本期已用的 LLM token（输入 + 输出） */
  tokensUsed: number;
  /** 本期已用的运行次数 */
  runsUsed: number;
  limits: QuotaLimits;
  /** 已用百分比（tokens），无限制时为 0 */
  tokensPercent: number;
  runsPercent: number;
}

function isUnlimited(value: number): boolean {
  return value < 0;
}

/**
 * 计算用量百分比。
 *
 * 三种边界：
 *   - 无限（limit < 0）→ 0（前端据此隐藏进度条）
 *   - **限额为 0** → 有用量就是 100，否则 0。
 *     不能直接相除：0/0 = NaN（JSON 序列化成 null，前端读 number 会崩），
 *     x/0 = Infinity。语义上 0 限额意味着"一个都不许用"。
 *   - 正常 → 百分比，上限 100
 */
function computePercent(used: number, limit: number): number {
  if (isUnlimited(limit)) return 0;
  if (limit === 0) return used > 0 ? 100 : 0;
  return Math.min(100, Math.round((used / limit) * 100));
}

/** 本期时间窗：自然月（UTC）。与账单周期一致，避免「月中重置」的困惑。 */
export function currentPeriod(now: Date = new Date()): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { start, end };
}

/**
 * 读取当前用量快照。
 *
 * 从 usage_daily 聚合本月数据。注意这里用 withTenant：usage_daily 启用了 RLS。
 */
export async function getUsageSnapshot(
  tenantId: string,
  now: Date = new Date(),
): Promise<UsageSnapshot> {
  const { start, end } = currentPeriod(now);

  return withTenant(tenantId, async (tx) => {
    // 订阅与其覆盖限额（企业合同可能定制）
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { planTier: true, overrides: true },
    });

    const tier: PlanTierName = (subscription?.planTier ?? 'FREE') as PlanTierName;

    // ⚠️ 限额以**数据库的 plans 表**为准，不是代码里的 DEFAULT_LIMITS。
    //
    //    管理端可以修改套餐限额（/v1/admin/plans/:tier），
    //    如果这里读硬编码常量，后台改了不生效 —— 用户看到套餐变了但配额没变。
    //
    //    查不到时回落到 DEFAULT_LIMITS：数据库异常不应该把所有人的配额变成 0
    //    （那会让整个平台不可用，比"配额暂时按默认值算"严重得多）。
    const plan = await tx.plan.findUnique({
      where: { tier },
      select: { limits: true },
    });

    const base = normalizePlanLimits(plan?.limits, DEFAULT_LIMITS[tier] ?? DEFAULT_LIMITS.FREE);

    // overrides 是 JSON，可能只覆盖部分字段
    const overrides = (subscription?.overrides ?? {}) as Partial<Record<keyof QuotaLimits, number>>;
    const limits: QuotaLimits = {
      llmTokensPerMonth: overrides.llmTokensPerMonth ?? base.llmTokensPerMonth,
      runsPerMonth: overrides.runsPerMonth ?? base.runsPerMonth,
      projects: overrides.projects ?? base.projects,
      kbBytes: overrides.kbBytes ?? base.kbBytes,
    };

    // 本月按类型聚合
    const rows = await tx.usageDaily.groupBy({
      by: ['kind'],
      where: {
        tenantId,
        day: { gte: start, lt: end },
      },
      _sum: { quantity: true },
    });

    let tokensUsed = 0;
    for (const row of rows) {
      if (row.kind === 'LLM_INPUT_TOKENS' || row.kind === 'LLM_OUTPUT_TOKENS') {
        tokensUsed += Number(row._sum.quantity ?? 0);
      }
    }

    // 运行次数：从 runs 表直接数（它是业务主键表，比加个 usage 类型更准确）
    const runsUsed = await tx.run.count({
      where: { tenantId, createdAt: { gte: start, lt: end } },
    });

    // ⚠️ 限额为 0 时必须特殊处理：`used / 0` 得到 Infinity 或 NaN。
    //    后者会让 JSON 序列化为 null，前端读 number 会崩；
    //    前者在 Math.min(100, ...) 后虽然是 100，但语义错了
    //    （0 限额意味着**一个都不许用**，不是"用满了"）。
    //
    //    实际场景：管理员把某套餐的 tokens 设为 0（暂停该档），
    //    或新建租户的配额尚未配置。
    const tokensPercent = computePercent(tokensUsed, limits.llmTokensPerMonth);
    const runsPercent = computePercent(runsUsed, limits.runsPerMonth);

    return {
      periodStart: start,
      periodEnd: end,
      tokensUsed,
      runsUsed,
      limits,
      tokensPercent,
      runsPercent,
    };
  });
}

/**
 * 配额守卫：超限时抛 402。
 *
 * 调用时机：**执行模型调用之前**。
 * 如果放在之后，用户拿不到结果却被告知超额——既浪费算力又体验更差。
 */
export async function assertQuota(
  tenantId: string,
  estimatedTokens: number,
  now: Date = new Date(),
): Promise<void> {
  const snapshot = await getUsageSnapshot(tenantId, now);

  if (
    !isUnlimited(snapshot.limits.llmTokensPerMonth) &&
    snapshot.tokensUsed + estimatedTokens > snapshot.limits.llmTokensPerMonth
  ) {
    throw new AppError(
      QUOTA_EXCEEDED_CODE,
      `本月 token 额度已用尽：已用 ${formatNumber(snapshot.tokensUsed)} / ${formatNumber(
        snapshot.limits.llmTokensPerMonth,
      )}。本次请求预计需要 ${formatNumber(estimatedTokens)} tokens。\n` +
        '请升级套餐，或在下个计费周期（' +
        snapshot.periodEnd.toISOString().slice(0, 10) +
        '）重置后继续。',
      402,
      {
        dimension: 'llmTokensPerMonth',
        used: snapshot.tokensUsed,
        limit: snapshot.limits.llmTokensPerMonth,
        requested: estimatedTokens,
        periodEnd: snapshot.periodEnd.toISOString(),
        upgradeUrl: '/settings/billing',
      },
    );
  }

  if (
    !isUnlimited(snapshot.limits.runsPerMonth) &&
    snapshot.runsUsed >= snapshot.limits.runsPerMonth
  ) {
    throw new AppError(
      QUOTA_EXCEEDED_CODE,
      `本月运行次数已用尽：${formatNumber(snapshot.runsUsed)} / ${formatNumber(
        snapshot.limits.runsPerMonth,
      )}。请升级套餐或等待下个周期重置。`,
      402,
      {
        dimension: 'runsPerMonth',
        used: snapshot.runsUsed,
        limit: snapshot.limits.runsPerMonth,
        periodEnd: snapshot.periodEnd.toISOString(),
      },
    );
  }
}

function formatNumber(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}K`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

/** 套餐是否支持该功能（如 BYO 密钥、SSO） */
export function planAllows(
  tier: PlanTierName,
  feature: 'byoProviderKeys' | 'sso' | 'auditExport',
): boolean {
  const order = PLAN_TIERS.indexOf(tier);
  switch (feature) {
    case 'byoProviderKeys':
      return order >= PLAN_TIERS.indexOf('PRO');
    case 'sso':
      return order >= PLAN_TIERS.indexOf('TEAM');
    case 'auditExport':
      return order >= PLAN_TIERS.indexOf('TEAM');
    default:
      return false;
  }
}
