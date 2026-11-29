import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { MemoryRateLimitStore, RedisRateLimitStore } from './rate-limit-store.js';

/**
 * 限流存储测试。
 *
 * 重点不在「能计数」，而在两件最容易做错的事：
 *
 * 1. **窗口语义**：计数器必须在窗口结束时重置。
 *    - 每次 INCR 都 PEXPIRE → 窗口不断延长，永远到不了上限（等于没限流）
 *    - 完全不设 PEXPIRE → 计数器永不过期（用户被永久封禁）
 *
 * 2. **降级行为**：Redis 不可用必须放行（fail-open）。
 *    「限流器挂了就拒绝一切」会把 Redis 抖动放大成全站故障。
 */

/** 把回调式接口包成 Promise，便于断言 */
function incrAsync(
  store: {
    incr: (
      key: string,
      cb: (e: Error | null, r?: { current: number; ttl: number }) => void,
    ) => void;
  },
  key: string,
): Promise<{ current: number; ttl: number }> {
  return new Promise((resolve, reject) => {
    store.incr(key, (error, result) => {
      if (error) reject(error);
      else resolve(result ?? { current: 0, ttl: 0 });
    });
  });
}

// ---------------------------------------------------------------------------
// 内存实现
// ---------------------------------------------------------------------------

describe('MemoryRateLimitStore：窗口语义', () => {
  it('首次请求计数为 1', async () => {
    const store = new MemoryRateLimitStore();
    const result = await incrAsync(store, 'k1');
    expect(result.current).toBe(1);
  });

  it('同一窗口内连续累加', async () => {
    const store = new MemoryRateLimitStore();
    await incrAsync(store, 'k1');
    await incrAsync(store, 'k1');
    const third = await incrAsync(store, 'k1');
    expect(third.current).toBe(3);
  });

  it('不同 key 互不影响', async () => {
    const store = new MemoryRateLimitStore();
    await incrAsync(store, 'user:a');
    await incrAsync(store, 'user:a');
    const other = await incrAsync(store, 'user:b');
    expect(other.current).toBe(1);
  });

  it('child() 返回**独立**实例，不同路由的 key 空间隔离', () => {
    /**
     * ⚠️ 这条断言以前是 `expect(child).toBe(store)` —— 它锁定了 bug。
     *
     * 所有路由共享同一个计数器时，正常浏览（6~11 个 GET）会把
     * 建租户（max 5）/ 登录（max 10）的配额耗尽 → 用户点"创建租户"直接 429。
     * 这是自伤 DoS，且只在生产（Redis store）暴露，开发用内置 LocalStore 测不出。
     */
    const store = new MemoryRateLimitStore();
    // ⚠️ 必须按插件真实调用形状传参：v10 传的是合并参数对象，路由信息在 routeInfo.url
    const a = store.child({ routeInfo: { url: '/v1/tenants', method: 'POST' } });
    const b = store.child({ routeInfo: { url: '/v1/auth/login', method: 'POST' } });

    expect(a).not.toBe(store);
    expect(b).not.toBe(store);
    expect(a).not.toBe(b);
  });

  it('不同路由的计数互不影响', () => {
    const store = new MemoryRateLimitStore();
    const tenants = store.child({ routeInfo: { url: '/v1/tenants', method: 'POST' } });
    const login = store.child({ routeInfo: { url: '/v1/auth/login', method: 'POST' } });

    // 在 login 上打满 3 次
    for (let i = 0; i < 3; i += 1) {
      login.incr('ip:1.2.3.4', () => undefined, 60_000);
    }

    // tenants 的计数必须仍从 1 开始
    let tenantsCount = 0;
    tenants.incr(
      'ip:1.2.3.4',
      (_e, r) => {
        tenantsCount = r?.current ?? 0;
      },
      60_000,
    );
    expect(tenantsCount).toBe(1);
  });

  it('incr 使用传入的 timeWindow，不写死 60 秒', () => {
    /**
     * 早期写死 ttlMs = 60_000，把登录（5m）压成 1m（宽松 5 倍）、
     * 建租户（1h）压成 1m（宽松 60 倍）。
     */
    const store = new MemoryRateLimitStore();
    let ttl = 0;
    store.incr(
      'k',
      (_e, r) => {
        ttl = r?.ttl ?? 0;
      },
      3_600_000, // 1 小时
    );
    expect(ttl).toBe(3_600_000);
  });

  it('timeWindow 支持字符串形式（插件默认传 "1 minute"）', () => {
    const store = new MemoryRateLimitStore();
    let ttl = 0;
    store.incr(
      'k2',
      (_e, r) => {
        ttl = r?.ttl ?? 0;
      },
      '5 minutes' as never,
    );
    expect(ttl).toBe(300_000);
  });

  it('回调错误参数为 null（成功路径）', async () => {
    const store = new MemoryRateLimitStore();
    const error = await new Promise<Error | null>((resolve) => {
      store.incr('k', (err) => resolve(err));
    });
    expect(error).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Redis 实现（假 redis）
// ---------------------------------------------------------------------------

function makeFakeRedis(behavior: { evalResult?: [number, number]; evalThrows?: boolean }): {
  redis: Redis;
  evalCalls: Array<{ script: string; key: string; args: string[] }>;
} {
  const evalCalls: Array<{ script: string; key: string; args: string[] }> = [];

  const fake = {
    async eval(script: string, _numKeys: number, key: string, ...args: string[]) {
      evalCalls.push({ script, key, args });
      if (behavior.evalThrows) throw new Error('ECONNREFUSED');
      return behavior.evalResult ?? [1, 60_000];
    },
  };

  return { redis: fake as unknown as Redis, evalCalls };
}

function configureStore(
  redis: Redis,
  onDegrade: (m: string, e: unknown) => void = () => undefined,
): RedisRateLimitStore {
  RedisRateLimitStore.configure({ redis, prefix: 'orbit:rl:', onDegrade });
  return new RedisRateLimitStore({});
}

describe('RedisRateLimitStore：原子计数', () => {
  it('使用 Lua 保证 INCR + PEXPIRE 原子性', async () => {
    const { redis, evalCalls } = makeFakeRedis({ evalResult: [3, 45_000] });
    const store = configureStore(redis);

    const result = await incrAsync(store, 'user:1');

    expect(result.current).toBe(3);
    expect(result.ttl).toBe(45_000);

    const script = evalCalls[0]?.script ?? '';
    expect(script).toContain('INCR');
    expect(script).toContain('PEXPIRE');
    // 只在首次创建时设过期，否则每次 INCR 都重置窗口 = 没限流
    expect(script).toContain('tonumber(current) == 1');
  });

  it('key 带前缀（避免与业务 key 冲突）', async () => {
    const { redis, evalCalls } = makeFakeRedis({});
    const store = configureStore(redis);
    await incrAsync(store, 'user:1');
    expect(evalCalls[0]?.key).toBe('orbit:rl:user:1');
  });

  it('child() 返回带路由前缀的独立实例（不能 return this）', () => {
    /**
     * ⚠️ 这条断言以前是 `toBe(store)` —— 它锁定了 bug。
     *
     * `return this` 让所有路由共用一个 Redis key：正常浏览 6~11 个 GET
     * 就会把建租户（max 5）/ 登录（max 10）的配额耗尽 → 自伤 DoS。
     * 开发环境用 LocalStore 测不出，只有生产（Redis store）才暴露。
     */
    const { redis } = makeFakeRedis({});
    const store = configureStore(redis);
    const child = store.child({ routeInfo: { url: '/v1/auth/login', method: 'POST' } });

    expect(child).not.toBe(store);
    // 不同路由的子实例彼此也不同
    const other = store.child({ routeInfo: { url: '/v1/tenants', method: 'POST' } });
    expect(child).not.toBe(other);
  });

  it('child() 的命名空间必须来自 routeInfo（插件 v10 的真实契约）', async () => {
    /**
     * ⚠️ 回归测试：早期按 `routeOptions.path` 直读，但 @fastify/rate-limit v10
     * 传的是 `mergeParams(..., { routeInfo })` —— path 在 routeInfo.url 上。
     * `undefined.replaceAll` → 生产 API 启动即崩溃重启循环；
     * 开发环境走内置 LocalStore，永远测不出。
     *
     * 这里行为级锁定：key 必须按 routeInfo.url + method 命名空间隔离。
     */
    const { redis, evalCalls } = makeFakeRedis({});
    const store = configureStore(redis);
    const login = store.child({ routeInfo: { url: '/v1/auth/login', method: 'POST' } });

    await incrAsync(login, 'user:1');
    expect(evalCalls[0]?.key).toBe('orbit:rl:POST_v1_auth_login:user:1');
  });

  it('child() 在 routeInfo 缺失时不崩溃（createRateLimit 装饰器路径传空对象）', () => {
    const { redis } = makeFakeRedis({});
    const store = configureStore(redis);
    // 插件 index.js:193：`store.child(mergeParams(global, options, { routeInfo: {} }))`
    expect(() => store.child({ routeInfo: {} })).not.toThrow();
    expect(() => store.child({})).not.toThrow();
  });

  it('PTTL 返回 -1（无过期）时归一化为 0', async () => {
    const { redis } = makeFakeRedis({ evalResult: [5, -1] });
    const store = configureStore(redis);

    const result = await incrAsync(store, 'k');
    // -1 是 Redis 的「永不过期」哨兵值，不能当负数传给插件
    expect(result.ttl).toBe(0);
  });
});

describe('RedisRateLimitStore：降级（fail-open）', () => {
  it('Redis 抛错时放行，且错误参数为 null', async () => {
    const { redis } = makeFakeRedis({ evalThrows: true });
    const store = configureStore(redis);

    // 关键：callback 的第一个参数必须是 null。
    // 传 Error 会让 @fastify/rate-limit 返回 500，把 Redis 抖动放大成全站故障。
    const error = await new Promise<Error | null>((resolve) => {
      store.incr('k', (err) => resolve(err));
    });
    expect(error).toBeNull();
  });

  it('降级时返回计数 0（任何合理上限下都会放行）', async () => {
    const { redis } = makeFakeRedis({ evalThrows: true });
    const store = configureStore(redis);

    const result = await incrAsync(store, 'k');
    expect(result.current).toBe(0);
    expect(result.ttl).toBe(0);
  });

  it('降级回调被调用（让故障可见）', async () => {
    const { redis } = makeFakeRedis({ evalThrows: true });
    const messages: string[] = [];
    const store = configureStore(redis, (message) => messages.push(message));

    await incrAsync(store, 'k');
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]).toContain('降级');
  });

  it('连续失败只告警一次（避免日志刷屏）', async () => {
    const { redis } = makeFakeRedis({ evalThrows: true });
    const messages: string[] = [];
    const store = configureStore(redis, (message) => messages.push(message));

    for (let i = 0; i < 5; i += 1) {
      await incrAsync(store, 'k');
    }
    // 只第一次告警；恢复时才再报一次
    expect(messages).toHaveLength(1);
  });

  it('未配置 deps 时直接放行（开发环境无 Redis）', async () => {
    // 不调用 configure，模拟未初始化
    const store = new RedisRateLimitStore({});
    const result = await incrAsync(store, 'k');
    expect(result.current).toBe(0);
  });
});

describe('实现一致性（换实现不应改变行为）', () => {
  it('成功路径的计数与 ttl 形状一致', async () => {
    const memory = new MemoryRateLimitStore();
    const { redis } = makeFakeRedis({ evalResult: [1, 60_000] });
    const redisStore = configureStore(redis);

    const m = await incrAsync(memory, 'k');
    const r = await incrAsync(redisStore, 'k');

    expect(m.current).toBe(r.current);
    expect(typeof m.ttl).toBe('number');
    expect(typeof r.ttl).toBe('number');
  });
});
