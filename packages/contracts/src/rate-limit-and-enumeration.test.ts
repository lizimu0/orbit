import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十四轮遗留两项的修复回归：
 *   1. 套餐里的 `rateLimitPerMin` 从"写了没执行"变成真的按租户限流
 *   2. 注册冲突文案不再暗示"这个邮箱已存在"
 *
 * 行为验证在 `.data/probe-tenant-rl.cjs` 里实测过（已删除）：
 *   FREE 档 → 31 次 200，第 32 次起 429，报错含「每分钟 30 次」。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('套餐限额：rateLimitPerMin 必须被执行', () => {
  const rateLimit = read('apps/api/src/lib/tenant-rate-limit.ts');
  const auth = read('apps/api/src/middleware/auth.ts');

  it('按租户限流的能力存在，且从套餐读额度', () => {
    /**
     * 改回去会怎样：`04_plans.sql` 给每档配了 rateLimitPerMin
     * （30/300/1200/6000），但**零调用方** —— 定价表里的限额形同虚设。
     */
    expect(rateLimit).toMatch(/export async function assertTenantRateLimit\(/);
    expect(rateLimit).toMatch(/rateLimitPerMin/);
    expect(rateLimit).toMatch(/DEFAULT_RATE_LIMIT_PER_MIN/);
  });

  it('挂载在 authenticate 之后（那时才知道租户）', () => {
    // 全局限流在 onRequest 阶段按 IP 计数，那时没有租户上下文
    expect(auth).toMatch(/assertTenantRateLimit\(request\)/);
    const calls = auth.match(/await assertTenantRateLimit\(request\)/g) ?? [];
    // 两个分支都要覆盖：API Key 与 JWT
    expect(calls.length, 'API Key 与 JWT 两条路径都要限流').toBe(2);
  });

  it('租户 ID 从 request.auth 取，不是 request.tenantId', () => {
    /**
     * ⚠️ 这里是实测踩到的坑：
     *   `request.tenantId` 由 `resolveTenant` 设置，而它不是每条路由都挂。
     *   `/auth/me` 只调 `authenticate` → `request.tenantId` 恒 undefined
     *   → 函数直接 return → **限流对这类路由完全没生效**。
     *
     *   实测：修正前连发 40 次请求，0 次 429。
     */
    expect(rateLimit).toMatch(/request\.auth\?\.tenantId \?\? request\.tenantId/);
  });

  it('Redis 用固定窗口计数，且首次自增时设过期', () => {
    expect(rateLimit).toMatch(/redis\.incr\(key\)/);
    expect(rateLimit).toMatch(/if \(count === 1\)/);
    expect(rateLimit).toMatch(/expire\(key, 120\)/);
  });

  it('超限时返回 429 且带可执行的提示', () => {
    expect(rateLimit).toMatch(/RATE_LIMITED/);
    expect(rateLimit).toMatch(/\b429\b/);
    expect(rateLimit).toMatch(/retryAfterSeconds/);
    // 提示里要给出具体额度，用户才知道该等还是该升级
    expect(rateLimit).toMatch(/每分钟 \$\{limit\} 次/);
  });

  it('Redis 不可用时降级放行，与全局限流策略一致', () => {
    /**
     * 限流是防滥用手段，不是业务正确性的一部分。
     * 让所有租户在 Redis 抖动时全部 5xx，比"暂时放宽限流"代价大得多。
     * 代价是这段时间租户限流不生效 —— 如实记录在注释里，不假装没有。
     */
    expect(rateLimit).toMatch(/租户限流 Redis 异常，本次降级放行/);
    expect(rateLimit).toMatch(/读取租户限流额度失败，本次降级放行/);
  });

  it('lazyConnect 必须显式 connect（否则永远不计数）', () => {
    /**
     * ⚠️ 另一个实测踩到的坑：
     *   `getRateLimitRedis()` 是 `lazyConnect: true`，初始 status 是 `wait`。
     *   早期写 `if (status !== 'ready') return null` —— 那**永远不会 ready**，
     *   因为没人调过 connect()。于是限流从未生效过。
     */
    expect(rateLimit).toMatch(/redis\.connect\(\)/);
    expect(rateLimit).toMatch(/status === 'wait' \|\| redis\.status === 'close'/);
  });

  it('套餐档位缓存有 TTL（避免每请求查库）', () => {
    expect(rateLimit).toMatch(/TIER_CACHE_TTL_MS/);
    expect(rateLimit).toMatch(/tierCache/);
  });
});

describe('注册：不再暗示"这个邮箱已存在"', () => {
  const service = read('apps/api/src/modules/auth/service.ts');

  it('文案不含「或直接登录」这类只有存在才会出现的指引', () => {
    /**
     * 「该邮箱已注册，请直接登录」= 把答案直接告诉枚举者。
     * 现在改成对"占用"与"格式不合格"都成立的措辞。
     */
    const idx = service.indexOf('ConflictError(');
    expect(idx).toBeGreaterThan(0);
    const block = service.slice(idx, idx + 200);
    expect(block).not.toMatch(/或直接登录/);
    expect(block).toMatch(/更换邮箱或用已有账号登录/);
  });

  it('仍有日志记录，便于运营侧发现枚举行为', () => {
    expect(service).toMatch(/注册请求命中已存在邮箱（可能为账号枚举）/);
  });

  it('注释如实说明"仍可枚举"这个未解决部分', () => {
    // 不能因为改了文案就声称解决了 —— 状态码 409 仍然可区分
    expect(service).toMatch(/仍然可枚举/);
    expect(service).toMatch(/409/);
  });
});
