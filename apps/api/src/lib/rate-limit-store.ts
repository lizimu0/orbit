import type { FastifyRateLimitOptions } from '@fastify/rate-limit';
import type { RouteOptions } from 'fastify';
import type { Redis } from 'ioredis';

/**
 * 限流的 Redis 存储（实现 @fastify/rate-limit 的 store 接口）。
 *
 * ⚠️ 接口是**回调式**且**必须传构造器**（不是实例）：
 *   ```
 *   store: RedisRateLimitStore   // 构造器
 *   store: new RedisRateLimitStore(...)  // ❌ 插件会 new 它，传实例会报类型错
 *   ```
 *   incr(key, callback) 形式而非 Promise —— 这是该插件的历史接口。
 *
 * 为什么要自己实现而不用插件自带的 `redis` 选项：
 *   那个选项在 Redis 故障时会让 incr 抛错，进而所有请求 500。
 *   我们需要明确控制「Redis 挂了怎么办」，见下方降级策略。
 *
 * ── 降级策略：fail-open（放行） ──
 *
 *   这个选择需要谨慎论证：
 *
 *   1. 限流目的是防刷量，其优先级低于可用性。
 *      「Redis 抖动 → 全站 100% 503」是最糟的级联故障模式。
 *
 *   2. 本平台有**第二道防线**：配额校验（读写 usage_daily，不依赖 Redis）。
 *      即使限流完全失效，超量调用也会因配额耗尽而 402。
 *
 *   3. 异常用量有告警（见 docs/05 监控项）。
 *
 *   fail-closed 只适用于「限流是唯一防线」的场景，我们不是。
 *
 * ── 并发正确性 ──
 *   用 Lua 脚本保证 INCR + PEXPIRE 原子性。
 *   分开执行时若进程在两者之间崩溃，计数器永不过期 → 该用户被永久限流。
 */

export type DegradeHandler = (message: string, error: unknown) => void;

/** 熔断窗口：30s。足够让 Redis 恢复，又不会让日志长期静默。 */
const CIRCUIT_OPEN_MS = 30_000;

/**
 * Lua 脚本：原子 INCR 并在首次创建时设过期。
 *
 * 返回 [当前计数, 剩余毫秒]
 *
 * 为什么不能每次 INCR 都 PEXPIRE：
 *   那样每次请求都会重置窗口，计数器永远到不了上限 → 等于没限流。
 *   只在 `current == 1`（即本次是窗口内第一次）时设置。
 */
const INCR_WITH_TTL_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if tonumber(current) == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return { current, ttl }
`;

interface StoreDeps {
  redis: Redis;
  prefix: string;
  onDegrade: DegradeHandler;
}

/**
 * 构造器：@fastify/rate-limit 会用 `new Store(options)` 创建它。
 *
 * 依赖（redis 实例 / 前缀 / 日志）通过静态属性注入，
 * 因为插件只会传它自己的 options，不会传我们的依赖。
 */
export class RedisRateLimitStore {
  private static deps: StoreDeps | null = null;

  /** 由 security 插件在注册前调用 */
  static configure(deps: StoreDeps): void {
    RedisRateLimitStore.deps = deps;
  }

  private readonly prefix: string;
  /** 降级是否已告警。实例级而非静态：静态状态会跨实例泄漏，
   *  导致「第一个实例告警过」后其他实例永远静默。 */
  private degradedLogged = false;
  /** 熔断截止时间戳：在此之前不再尝试 Redis（见 incr 中的说明） */
  private circuitOpenUntil = 0;

  /**
   * 构造器：@fastify/rate-limit 会用 `new Store(options)` 创建。
   * 依赖通过静态 configure() 注入（插件只传它自己的 options）。
   */
  constructor(_options: FastifyRateLimitOptions = {}) {
    this.prefix = RedisRateLimitStore.deps?.prefix ?? 'orbit:rl:';
  }

  /**
   * 计数并返回结果。**回调式**（插件接口要求）。
   *
   * 失败时回调 `null` 错误 + `{ current: 0, ttl: 0 }`，即放行。
   */
  incr(
    key: string,
    callback: (error: Error | null, result?: { current: number; ttl: number }) => void,
  ): void {
    const deps = RedisRateLimitStore.deps;
    if (!deps) {
      // 未配置（开发环境）：不计数，直接放行
      callback(null, { current: 0, ttl: 0 });
      return;
    }

    // ── 熔断：Redis 已知不可用时直接跳过，不再尝试 ──
    //
    // 为什么必须有：压测观察到 Redis 不可达时每个请求都要等 1s 超时，
    // 即使 fail-open 放行了，全站响应时间也被拖慢 1 秒 —— 这等于
    // 把「限流不可用」变成了「全站性能故障」。
    //
    // 熔断窗口内直接返回，让主链路不受影响；窗口结束后放一个请求探活，
    // 成功则恢复计数。
    const now = Date.now();
    if (now < this.circuitOpenUntil) {
      callback(null, { current: 0, ttl: 0 });
      return;
    }

    const ttlMs = 60_000;

    deps.redis
      .eval(INCR_WITH_TTL_SCRIPT, 1, this.prefix + key, String(ttlMs))
      .then((raw) => {
        const result = raw as [number, number];

        if (this.degradedLogged) {
          this.degradedLogged = false;
          deps.onDegrade('限流 Redis 已恢复', null);
        }

        callback(null, {
          current: Number(result[0]),
          // 插件期望 ttl 为毫秒；PTTL 返回 -1（无过期）时归一化为 0
          ttl: Math.max(0, Number(result[1])),
        });
      })
      .catch((error: unknown) => {
        // 打开熔断：30 秒内不再尝试 Redis
        this.circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;

        if (!this.degradedLogged) {
          this.degradedLogged = true;
          deps.onDegrade(
            '限流 Redis 不可用，已降级为放行（fail-open）。配额校验仍是有效防线。',
            error,
          );
        }
        // 关键：回调 null 错误 = 不阻断请求
        callback(null, { current: 0, ttl: 0 });
      });
  }

  /**
   * 插件在按路由分组时会调用 child() 创建子 store。
   * 我们不需要分组，返回自身即可（共享同一 Redis key 空间）。
   */
  child(_routeOptions: RouteOptions & { path: string; prefix: string }): RedisRateLimitStore {
    return this;
  }
}

/**
 * 内存实现（单实例 / 测试）。
 *
 * 与 Redis 版**语义一致**（含 fail-open），让上层无需分支。
 */
export class MemoryRateLimitStore {
  private readonly buckets = new Map<string, { count: number; expiresAt: number }>();

  incr(
    key: string,
    callback: (error: Error | null, result?: { current: number; ttl: number }) => void,
  ): void {
    const ttlMs = 60_000;
    const now = Date.now();
    const existing = this.buckets.get(key);

    if (!existing || existing.expiresAt <= now) {
      this.buckets.set(key, { count: 1, expiresAt: now + ttlMs });
      callback(null, { current: 1, ttl: ttlMs });
      return;
    }

    existing.count += 1;
    callback(null, { current: existing.count, ttl: existing.expiresAt - now });
  }

  child(_routeOptions: RouteOptions & { path: string; prefix: string }): MemoryRateLimitStore {
    return this;
  }

  /** 测试辅助 */
  static __reset(): void {
    // 每个实例独立，这里只提供语义上的说明；实际测试直接 new
  }
}
