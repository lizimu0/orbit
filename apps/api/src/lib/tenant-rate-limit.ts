import { PLAN_TIERS, type PlanTierName } from '@orbit/config';
import { withTenant } from '@orbit/db';
import type { FastifyRequest } from 'fastify';
import { AppError } from './errors.js';
import { logger } from './logger.js';
import { getRateLimitRedis } from './rate-limit-redis.js';

/**
 * 租户级限流：按套餐的 `rateLimitPerMin` 限制请求数。
 *
 * ── 为什么需要（第十四轮）──
 *
 *   `04_plans.sql` 里给每档都配了 `rateLimitPerMin`（30 / 300 / 1200 / 6000），
 *   但**没有任何代码读过它** —— 定价表里写了限额，实际不存在。
 *
 *   现有的全局限流（`security.ts`）是**按 IP** 的：
 *     · 一个租户的多个用户共用出口 IP 时，会互相挤占同一个桶
 *     · 反过来，一个租户换 IP 就能绕过
 *   两者维度不同，不能互相替代：
 *     · IP 限流  → 防单点滥用 / 爬虫
 *     · 租户限流 → 兑现套餐承诺（买的额度）
 *
 * ── 为什么放在 `authenticate` 之后 ──
 *
 *   租户 ID 只有在鉴权之后才知道。全局限流在 `onRequest` 阶段跑，
 *   那时没有租户上下文——所以这一层必须挂在鉴权内部。
 *
 * ── 降级策略 ──
 *
 *   Redis 不可用时**放行**，与全局限流一致（`rate-limit-redis.ts` 的选择）。
 *   理由：限流是防滥用手段，不是业务正确性的一部分。让所有租户在
 *   Redis 抖动时全部 5xx，比"暂时放宽限流"代价大得多。
 *   代价是 Redis 挂掉期间租户限流不生效 —— 这一点如实记录，不假装没有。
 */

/** 套餐档位缓存 TTL：档位极少变动，5 分钟足够，避免每请求查库 */
const TIER_CACHE_TTL_MS = 5 * 60 * 1000;

interface TierCacheEntry {
  tier: PlanTierName;
  rateLimitPerMin: number;
  expiresAt: number;
}

const tierCache = new Map<string, TierCacheEntry>();

/** 测试用：清空档位缓存 */
export function __clearTenantRateLimitCache(): void {
  tierCache.clear();
}

/** 各档位的默认每分钟请求数（与 04_plans.sql 基线一致） */
const DEFAULT_RATE_LIMIT_PER_MIN: Record<PlanTierName, number> = {
  FREE: 30,
  PRO: 300,
  TEAM: 1200,
  ENTERPRISE: 6000,
};

/**
 * 读租户的限流额度（带缓存）。
 *
 * 套餐限额可能被 `subscriptions.overrides` 覆盖（企业合同），
 * 所以优先读 overrides，再回落到 plans.limits，最后用内置基线。
 */
async function loadTenantRateLimit(tenantId: string): Promise<number> {
  const now = Date.now();
  const cached = tierCache.get(tenantId);
  if (cached && cached.expiresAt > now) return cached.rateLimitPerMin;

  const resolved = await withTenant(tenantId, async (tx) => {
    const sub = await tx.subscription.findUnique({
      where: { tenantId },
      select: { planTier: true, overrides: true },
    });
    const tier = (sub?.planTier ?? 'FREE') as PlanTierName;

    // overrides 是手工配置的任意 JSON，必须校验类型再用
    const override = (sub?.overrides as { rateLimitPerMin?: unknown } | null)?.rateLimitPerMin;
    if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
      return { tier, limit: Math.floor(override) };
    }

    const plan = await tx.plan.findUnique({ where: { tier }, select: { limits: true } });
    const raw = (plan?.limits as { rateLimitPerMin?: unknown } | null)?.rateLimitPerMin;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return { tier, limit: Math.floor(raw) };
    }

    return { tier, limit: DEFAULT_RATE_LIMIT_PER_MIN[tier] ?? 30 };
  });

  tierCache.set(tenantId, {
    ...resolved,
    rateLimitPerMin: resolved.limit,
    expiresAt: now + TIER_CACHE_TTL_MS,
  });
  return resolved.limit;
}

/**
 * 固定窗口计数：`INCR` 一个按分钟取整的 key，首次自增时设过期。
 *
 * 为什么用固定窗口而不是滑动窗口/令牌桶：
 *   · 固定窗口只需 2 次 Redis 往返（INCR + EXPIRE 首次）
 *   · 租户限流的目标是"别让一个租户打爆平台"，边界突刺可接受
 *   · 滑动窗口要存每个请求的时间戳，内存与复杂度都高一个量级
 *
 * 已知缺点：窗口边界处允许双倍突发（59 秒打满 + 01 秒再打满）。
 * 对"防租户滥用"这个目标无实质影响，如实记录。
 */
async function countRequest(tenantId: string): Promise<number | null> {
  const redis = getRateLimitRedis();
  if (!redis) return null; // 未配置 Redis（开发/测试）→ 不限

  /**
   * ⚠️ **`lazyConnect: true` 意味着首次使用必须显式 connect()。**
   *
   *   早期这里判 `redis.status !== 'ready'` 就放行 —— 那是个**永不放行**的写错：
   *   lazy 模式下初始 status 是 `wait`，不调 connect() 就永远是 `wait`
   *   → 每次请求都被判为"未就绪" → 租户限流**从未生效过**。
   *
   *   现在：连接中/未连接时先 connect()（幂等，已连接时是空操作），
   *   只有真正 `end`（不可用）才放行。
   */
  if (redis.status === 'wait' || redis.status === 'close') {
    redis.connect().catch(() => undefined);
    // 本次先放行：连接是异步的，等它建好就好。下次请求开始计数。
    return null;
  }
  if (redis.status === 'end') return null;

  // key 按分钟取整：同一分钟内的所有请求落在同一个桶
  const minute = Math.floor(Date.now() / 60_000);
  const key = `orbit:tenant-rl:${tenantId}:${minute}`;

  try {
    const count = await redis.incr(key);
    // 首次自增时设过期（120 秒留出窗口切换的余量，避免 key 永不过期堆积）
    if (count === 1) {
      await redis.expire(key, 120);
    }
    return count;
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error), tenantId },
      '租户限流 Redis 异常，本次降级放行',
    );
    return null;
  }
}

/**
 * 在鉴权之后调用：超出套餐的 `rateLimitPerMin` 时抛 429。
 *
 * ⚠️ **租户 ID 从 `request.auth.tenantId` 取，不是 `request.tenantId`。**
 *
 *   `request.tenantId` 由 `resolveTenant` 中间件设置，而它**不是每条路由都挂**：
 *   `/auth/me` 这类只依赖 JWT 声明的路由只调 `authenticate`。
 *   早期这里读 `request.tenantId` → 在那些路由上恒为 undefined
 *   → 函数直接 return → **限流对它们完全没生效**（实测：40 次请求 0 次 429）。
 *
 *   `authenticate` 的两个分支都会设置 `request.auth.tenantId`，所以它更可靠。
 */
export async function assertTenantRateLimit(request: FastifyRequest): Promise<void> {
  const tenantId = request.auth?.tenantId ?? request.tenantId;
  if (!tenantId) return; // 无租户上下文（如仅用户级操作）→ 不限制

  let limit: number;
  try {
    limit = await loadTenantRateLimit(tenantId);
  } catch (error) {
    /**
     * 读额度失败（DB 抖动）同样降级放行：
     * 因为查不到套餐就把请求拒掉，会把"数据库慢"放大成"全站不可用"。
     */
    logger.warn(
      { err: error instanceof Error ? error.message : String(error), tenantId },
      '读取租户限流额度失败，本次降级放行',
    );
    return;
  }

  if (limit <= 0) return; // 0 或负数视为不限制（与 PLAN_TIERS 的语义一致）

  const count = await countRequest(tenantId);
  if (count === null) return; // Redis 不可用 → 放行
  if (count <= limit) return;

  const retryAfterSeconds = 60 - (Math.floor(Date.now() / 1000) % 60);
  throw new AppError(
    'RATE_LIMITED',
    `请求过于频繁：当前套餐限制为每分钟 ${limit} 次。请在 ${retryAfterSeconds} 秒后重试，或升级套餐。`,
    429,
    { limit, window: '1m', retryAfterSeconds },
  );
}

/**
 * 套餐档位的合法列表（供测试断言覆盖完整性）。
 *
 * 单独导出而不是内联，是因为 `planAllows` 与这里必须用**同一套档位顺序**——
 * 两处各写一份必然漂移。
 */
export const TENANT_RATE_LIMIT_TIERS = PLAN_TIERS;
