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
  /** 本期已用的 token（输入 + 输出 + 缓存 + 嵌入） */
  tokensUsed: number;
  /** 本期已用的运行次数 */
  runsUsed: number;
  /** 当前持有的项目数（不含已删除） */
  projectsUsed: number;
  /** 知识库占用的字节数 */
  kbBytesUsed: number;
  /** 已用席位（ACTIVE 成员数） */
  seatsUsed: number;
  limits: QuotaLimits;
  /** 已用百分比，无限制时为 0 */
  tokensPercent: number;
  runsPercent: number;
  projectsPercent: number;
  kbBytesPercent: number;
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
      select: { planTier: true, overrides: true, status: true },
    });

    /**
     * ⚠️ **订阅失效时回落到 FREE 配额（P1-6）。**
     *
     * 早期只看 `subscription.planTier`，不看 status：
     *   - CANCELED（已取消）仍享受 PRO 的 1000 万 token 配额
     *   - INCOMPLETE（付款未完成）同样享受
     *   - TRIALING 也按全量付费配额算（这个可以接受：试用期就该能用）
     *
     * 取消后继续占着付费额度，等于"取消也不影响使用" —— 直接影响付费转化。
     *
     * 保留 TRIALING：试用期的配额本来就该是完整套餐。
     */
    const subscriptionActive =
      subscription?.status === 'ACTIVE' || subscription?.status === 'TRIALING';

    const tier: PlanTierName = subscriptionActive
      ? ((subscription?.planTier ?? 'FREE') as PlanTierName)
      : // 订阅失效/不存在：用租户自身的 tier 做保底（通常是 FREE）
        (((await tx.tenant.findUnique({ where: { id: tenantId }, select: { planTier: true } }))
          ?.planTier ?? 'FREE') as PlanTierName);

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

    /**
     * overrides 是 JSON，可能只覆盖部分字段。
     *
     * ⚠️ **必须清洗，不能直接 `as`（P1-6）。**
     *
     *   overrides 由管理端或 SQL 手工写入，值是任意 JSON：
     *     {"llmTokensPerMonth": "unlimited"}  → `?? base` 不会触发（字符串非 nullish）
     *       → limits 变成字符串 → 后续 `used > limit` 比较恒为 false → **配额永久失效**
     *     {"projects": -5}  → 负数被当作"无限"（isUnlimited 判 < 0）→ 同样失效
     *
     *   normalizePlanLimits 只接受有限数字、保留 -1 的无限语义、
     *   其余负值按 0 处理。非法值则回落到 base。
     */
    const overrides = normalizePlanLimits(subscription?.overrides, base);
    const limits: QuotaLimits = {
      llmTokensPerMonth: overrides.llmTokensPerMonth,
      runsPerMonth: overrides.runsPerMonth,
      projects: overrides.projects,
      kbBytes: overrides.kbBytes,
    };

    /**
     * 用量聚合：**历史天用汇总表 + 当日用事实表**。
     *
     * ⚠️ 只查 `usage_daily` 会有 **1 小时的免费盲窗**。
     *
     *   `usage_daily` 由小时级 rollup 任务写入（每小时第 5 分钟跑）。
     *   刚产生的用量在汇总前查不到 → 配额判断看到的是"更少的使用量"
     *   → 用户在每小时的前 5 分钟（以及汇总延迟期间）可以超额使用而不被拦。
     *
     *   这不只是"晚一点扣费"：配额是硬限制，越过之后整月的额度就失效了。
     *
     * 做法：
     *   - `day < 今天`：用 usage_daily（已汇总，便宜）
     *   - `day = 今天`：用 usage_events（实时，准确）
     *   两者相加即为本月真实用量。
     */
    const todayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );

    const [dailyRows, todayRows] = await Promise.all([
      // 历史天：取汇总表（严格早于今天）
      tx.usageDaily.groupBy({
        by: ['kind'],
        where: { tenantId, day: { gte: start, lt: todayStart } },
        _sum: { quantity: true },
      }),
      // 今天：取事实表，避免等待 rollup
      tx.usageEvent.groupBy({
        by: ['kind'],
        where: { tenantId, occurredAt: { gte: todayStart, lt: end } },
        _sum: { quantity: true },
      }),
    ]);

    /**
     * token 口径包含三类：
     *   - LLM_INPUT_TOKENS / LLM_OUTPUT_TOKENS：对话
     *   - LLM_CACHED_TOKENS：命中缓存的输入（**占额度**，否则可刷缓存绕配额）
     *   - EMBEDDING_TOKENS：向量化（同样消耗成本，必须计入）
     *
     * 早期只算前两类 —— 文档入库的 embedding 完全不占配额，
     * 租户可以无限上传文档而不触发任何限制。
     */
    const TOKEN_KINDS = new Set([
      'LLM_INPUT_TOKENS',
      'LLM_OUTPUT_TOKENS',
      'LLM_CACHED_TOKENS',
      'EMBEDDING_TOKENS',
    ]);

    let tokensUsed = 0;
    for (const row of [...dailyRows, ...todayRows]) {
      if (TOKEN_KINDS.has(row.kind)) {
        tokensUsed += Number(row._sum.quantity ?? 0);
      }
    }

    // 运行次数：从 runs 表直接数（它是业务主键表，比加个 usage 类型更准确）
    const runsUsed = await tx.run.count({
      where: { tenantId, createdAt: { gte: start, lt: end } },
    });

    /**
     * 客观资源占用（不是"用量"，而是"当前持有量"）。
     *
     * 这三项此前**从未被执行**：`Plan.limits` 里配了 projects / kbBytes，
     * 但没有任何代码读它们做校验 —— 免费版可以建无限项目、无限上传。
     */
    const [projectsUsed, kbBytesRows, membersUsed] = await Promise.all([
      /**
       * 项目数：ARCHIVED 也计入。
       *
       * 归档项目的数据仍然存在（可以恢复），所以它确实占用额度 ——
       * 不计入的话，用户可以"归档"来无限绕过项目数上限。
       */
      tx.project.count({ where: { tenantId } }),
      /**
       * 知识库占用字节数。
       *
       * 用文档表的 size_bytes 求和，而不是查对象存储 ——
       * 存储是外部依赖，配额校验不能依赖它可用；
       * 且文档记录的 size_bytes 就是入库时写入的真实大小。
       */
      tx.document.aggregate({
        where: { tenantId, status: { not: 'FAILED' } },
        _sum: { sizeBytes: true },
      }),
      // 成员数（seats）：只数 ACTIVE 的成员
      tx.membership.count({ where: { tenantId, status: 'ACTIVE' } }),
    ]);

    const kbBytesUsed = Number(kbBytesRows._sum.sizeBytes ?? 0);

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
      /** 当前持有的项目数（不含 DELETED） */
      projectsUsed,
      /** 知识库占用字节（所有未 FAILED 文档的 size_bytes 之和） */
      kbBytesUsed,
      /** ACTIVE 成员数 == 已用席位 */
      seatsUsed: membersUsed,
      limits,
      tokensPercent,
      runsPercent,
      projectsPercent: computePercent(projectsUsed, limits.projects),
      kbBytesPercent: computePercent(kbBytesUsed, limits.kbBytes),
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

/**
 * 资源限额守卫：项目数 / 知识库字节数 / 席位。
 *
 * ── 为什么必须单独实现 ──
 *
 *   `Plan.limits` 里早就配了 `projects` 与 `kbBytes`（FREE 1 个 / 50 MB），
 *   但**没有任何代码读它们做校验** —— 免费版可以建无限项目、无限上传文档。
 *   配额文档写着有上限，实际不执行，这比没有限额更糟（误导用户）。
 *
 * ── 为什么按"增量"而不是"绝对量"判断 ──
 *
 *   这是**持有的资源**，不是"本期用量"：删掉项目后额度立刻恢复。
 *   所以传入的是"这次操作会新增多少"，与当前占用相加后比较。
 */
export async function assertResourceQuota(
  tenantId: string,
  dimension: 'projects' | 'kbBytes' | 'seats',
  delta: number,
  now: Date = new Date(),
): Promise<void> {
  const snapshot = await getUsageSnapshot(tenantId, now);

  if (dimension === 'projects') {
    const limit = snapshot.limits.projects;
    if (!isUnlimited(limit) && snapshot.projectsUsed + delta > limit) {
      throw new AppError(
        QUOTA_EXCEEDED_CODE,
        `项目数已达上限：${snapshot.projectsUsed} / ${limit}。请删除不再使用的项目，或升级套餐。`,
        402,
        { dimension: 'projects', used: snapshot.projectsUsed, limit, requested: delta },
      );
    }
    return;
  }

  if (dimension === 'kbBytes') {
    const limit = snapshot.limits.kbBytes;
    if (!isUnlimited(limit) && snapshot.kbBytesUsed + delta > limit) {
      throw new AppError(
        QUOTA_EXCEEDED_CODE,
        `知识库容量已满：${formatBytes(snapshot.kbBytesUsed)} / ${formatBytes(limit)}。` +
          `本次上传需要 ${formatBytes(delta)}。请删除旧文档，或升级套餐。`,
        402,
        { dimension: 'kbBytes', used: snapshot.kbBytesUsed, limit, requested: delta },
      );
    }
    return;
  }

  // seats：席位上限来自套餐 limits.seats（不是 QuotaLimits 的字段，单独读）
  const seatsLimit = await withTenant(tenantId, async (tx) => {
    const sub = await tx.subscription.findUnique({
      where: { tenantId },
      select: { planTier: true },
    });
    const tier = (sub?.planTier ?? 'FREE') as PlanTierName;
    const plan = await tx.plan.findUnique({ where: { tier }, select: { limits: true } });
    const raw = (plan?.limits as { seats?: unknown } | null)?.seats;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SEATS[tier] ?? 2;
    return raw === -1 ? -1 : Math.max(0, raw);
  });

  if (seatsLimit >= 0 && snapshot.seatsUsed + delta > seatsLimit) {
    throw new AppError(
      QUOTA_EXCEEDED_CODE,
      `席位已满：${snapshot.seatsUsed} / ${seatsLimit}。请移除成员，或升级套餐。`,
      402,
      { dimension: 'seats', used: snapshot.seatsUsed, limit: seatsLimit, requested: delta },
    );
  }
}

/** limits 里没有 seats 时的兜底（与 04_plans.sql 的基线一致） */
const DEFAULT_SEATS: Record<PlanTierName, number> = {
  FREE: 2,
  PRO: 10,
  TEAM: 50,
  ENTERPRISE: -1,
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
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
