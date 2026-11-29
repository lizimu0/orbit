import type { FastifyRateLimitOptions } from '@fastify/rate-limit';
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
 * 把插件传入的 timeWindow 归一化为毫秒。
 *
 * 插件可能给数字（毫秒）或字符串（'1 minute' / '5 minutes'）。
 * 归一化失败时回落到 60 秒 —— 与插件的全局默认一致，至少不会让限流失效。
 *
 * ⚠️ 早期这里写死 `60_000`，忽略了插件传的值：
 *   登录（5m）被压成 1m → 宽松 5 倍
 *   建租户（1小时）被压成 1m → 宽松 60 倍
 */
function normalizeTimeWindow(timeWindow: number | string | undefined): number {
  if (typeof timeWindow === 'number' && Number.isFinite(timeWindow) && timeWindow > 0) {
    return Math.floor(timeWindow);
  }
  if (typeof timeWindow === 'string') {
    const parsed = parseTimeWindowString(timeWindow);
    if (parsed > 0) return parsed;
  }
  return 60_000;
}

/** 解析 '1 minute' / '5 minutes' / '1 hour' / '30 seconds' 这类写法 */
function parseTimeWindowString(value: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(millisecond|second|minute|hour|day)s?\s*$/i.exec(value);
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  const factor =
    unit === 'millisecond'
      ? 1
      : unit === 'second'
        ? 1000
        : unit === 'minute'
          ? 60_000
          : unit === 'hour'
            ? 3_600_000
            : unit === 'day'
              ? 86_400_000
              : 0;
  return factor > 0 ? Math.floor(amount * factor) : 0;
}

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
 * @fastify/rate-limit v10 传给 child() 的参数形状：合并后的限流配置 +
 * `{ routeInfo: routeOptions }`。routeInfo 可能缺失（createRateLimit
 * 装饰器路径传 `{ routeInfo: {} }`），全部字段必须容错。
 *
 * ⚠️ 插件的 .d.ts 声明还停留在旧契约（`child(routeOptions: RouteOptions &
 * { path; prefix })`），与运行时行为不一致。顶层保留 path/method 可选字段
 * 既是为了过类型检查，也是防御：万一插件未来改回传 routeOptions 本身。
 */
export interface RateLimitChildParams {
  routeInfo?: {
    method?: string | string[];
    /** fastify v5 的路径字段（插件自带 RedisStore 读的就是它） */
    url?: string;
    /** 兼容旧写法/防御性读取 */
    path?: string;
  };
  /** 旧契约字段：插件类型声明层面仍要求兼容 */
  method?: string | string[];
  path?: string;
  prefix?: string;
  /** 防御：万一插件未来把 fastify v5 的 url 放到顶层 */
  url?: string;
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

  private prefix: string;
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
   * ⚠️ `timeWindow` 必须用插件传入的值，不能写死。
   *
   *   @fastify/rate-limit 把每个路由配置的 timeWindow 作为第 3 个参数传进来：
   *     全局 1 分钟 / 登录 5 分钟 / 注册 10 分钟 / 建租户 1 小时 / 上传文档 1 小时
   *
   *   早期写死 `ttlMs = 60_000`，把所有窗口压成 1 分钟：
   *     登录（5m → 1m）宽松 5 倍，建租户（1h → 1m）宽松 60 倍。
   *   限流形同虚设，且没有任何报错 —— 只有压测才会发现。
   *
   * 失败时回调 `null` 错误 + `{ current: 0, ttl: 0 }`，即放行。
   */
  incr(
    key: string,
    callback: (error: Error | null, result?: { current: number; ttl: number }) => void,
    timeWindow?: number,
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

    const ttlMs = normalizeTimeWindow(timeWindow);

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
   *
   * ⚠️ **必须返回带路由前缀的独立实例，不能 `return this`。**
   *
   * `@fastify/rate-limit` 会为每个配置了独立限额的路由创建子 store，
   * 各路由的 key 空间必须隔离。直接返回自身会导致**所有路由共享同一个 key**
   * （`orbit:rl:<prefix><ip>`）：
   *
   *   正常用户打开控制台 → 6~11 个 GET 请求（各自 max 不同但共用一个计数器）
   *   → 计数器迅速逼近建租户（max 5）或登录（max 10）的阈值
   *   → 用户点「创建租户」或「登录」直接 429 —— **自伤 DoS**。
   *
   * 实测从未暴露的原因：开发环境 `createRateLimitStore` 返回 null，
   * 走插件内置的 LocalStore（它自己正确处理了 child），只有生产才用 Redis。
   *
   * ⚠️ v10 的调用契约：child() 收到的不是 routeOptions 本身，而是**合并后的
   * 限流参数对象**，路由信息嵌在 `routeInfo` 里（插件 index.js 的 onRoute hook：
   * `store.child(mergeParams(global, config.rateLimit, { routeInfo }))`），
   * 且 fastify v5 的路径字段是 `url` 不是 `path`（插件自带 RedisStore 也是
   * 这么读的）。早期按 `routeOptions.path` 直读 → `undefined.replaceAll` →
   * 生产 API 注册第一条带 rateLimit 配置的路由即崩溃、重启循环。
   * 开发环境走 LocalStore 测不出，只有真实部署才暴露。
   *
   * 子实例共享同一个 Redis 连接与前缀基座，只是 key 的命名空间不同。
   */
  child(params: RateLimitChildParams): RedisRateLimitStore {
    // 用 method + 规范化路径作为命名空间。
    // 只取 path 不够：同一 path 的不同 method 可能有不同限额。
    // routeInfo 缺失时退回顶层字段（旧契约 / createRateLimit 装饰器路径）
    const info = params.routeInfo ?? params;
    const method = (info.method ?? 'ALL').toString().toUpperCase();
    // 路径里的 ':' 是参数占位符，替换成 '_' 避免与 key 分隔符混淆
    const path = (info.url ?? info.path ?? '').replaceAll('/', '_').replaceAll(':', '');

    const scoped = new RedisRateLimitStore();
    scoped.prefix = `${this.prefix}${method}${path}:`;
    return scoped;
  }
}

/**
 * 内存实现（单实例 / 测试）。
 *
 * 与 Redis 版**语义一致**（含 fail-open），让上层无需分支。
 */
export class MemoryRateLimitStore {
  private readonly buckets = new Map<string, { count: number; expiresAt: number }>();
  /** 路由级命名空间（见 child()） */
  private scope = '';

  incr(
    key: string,
    callback: (error: Error | null, result?: { current: number; ttl: number }) => void,
    timeWindow?: number,
  ): void {
    // 与 Redis store 一致：用插件传入的窗口，不能写死 60s
    const ttlMs = normalizeTimeWindow(timeWindow);
    const scopedKey = `${this.scope}${key}`;
    const now = Date.now();
    const existing = this.buckets.get(scopedKey);

    if (!existing || existing.expiresAt <= now) {
      this.buckets.set(scopedKey, { count: 1, expiresAt: now + ttlMs });
      callback(null, { current: 1, ttl: ttlMs });
      return;
    }

    existing.count += 1;
    callback(null, { current: existing.count, ttl: existing.expiresAt - now });
  }

  /**
   * 路由级隔离。
   *
   * 与 RedisRateLimitStore.child() 同样的理由：所有路由共用一个计数器会导致
   * 正常浏览产生的请求把建租户/登录的配额耗尽（自伤 DoS）。
   * 内存 store 也必须分组，否则开发环境测不出、生产才炸。
   */
  child(params: RateLimitChildParams): MemoryRateLimitStore {
    const info = params.routeInfo ?? params;
    const method = (info.method ?? 'ALL').toString().toUpperCase();
    const path = (info.url ?? info.path ?? '').replaceAll('/', '_').replaceAll(':', '');
    const scoped = new MemoryRateLimitStore();
    scoped.scope = `${method}${path}:`;
    return scoped;
  }

  /** 测试辅助 */
  static __reset(): void {
    // 每个实例独立，这里只提供语义上的说明；实际测试直接 new
  }
}
