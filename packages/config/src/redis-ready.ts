/**
 * 等 ready 所需的最小客户端形状。
 *
 * 为什么不用 `import type { Redis } from 'ioredis'`：
 * `@orbit/config` 是**不依赖 ioredis** 的纯配置包，只为类型标注引入一个运行时依赖
 * 不划算。这里用结构化类型描述实际用到的 4 个成员，
 * ioredis 的实例天然满足它（结构化类型不需要显式 implements）。
 */
export interface WaitableRedis {
  status: string;
  connect(): Promise<unknown>;
  once(event: 'ready' | 'end', listener: () => void): unknown;
  removeListener(event: 'ready' | 'end', listener: () => void): unknown;
}

/**
 * 「等到 Redis 真正可用」的共享实现。
 *
 * ── 为什么需要这个函数 ──
 *
 *   本项目所有客户端都配了 `lazyConnect: true` + `enableOfflineQueue: false`：
 *
 *     · `lazyConnect` —— 不主动建连，省得进程一启动就去连可能不存在的 Redis
 *     · `enableOfflineQueue: false` —— 重连期间不排队，避免请求堆积
 *
 *   两者**同时**开启时有一个必然结果：ioredis 的放行判据是
 *   `status === 'ready'` 且 stream 可写，所以连接未就绪期间的**每条命令都会被立刻拒绝**
 *   （「Stream isn't writeable and enableOfflineQueue options is false」）。
 *
 *   于是凡是用这两个选项的客户端，发命令前都必须真的等到 ready。
 *
 * ── 三次迭代才写对（2026-11-29 实测记录）──
 *
 *   1. 原始：直接发命令 → 冷启动第一条必失败
 *      （/readyz 首次 503；worker 释放配额预扣报 Stream isn't writeable）
 *
 *   2. 第一版修复：`client.connect().catch(() => undefined)` 后立刻发命令 → **仍然失败**。
 *      因为 `connect()` 只**发起**建连，返回的 Promise 在 ready 时才 resolve，
 *      而 await 之前 status 还是 `connecting`。
 *      实测日志：`redis 未就绪（status=connecting）`
 *
 *   3. 现在：调用 `connect()` 并 **等它 resolve**（那才是 ready），
 *      若已在连接中（connect 会 reject「already connecting/connected」）
 *      则退化为等 `ready` 事件，并带超时兜底。
 *
 * ── 超时为什么必须有 ──
 *
 *   Redis 真的不可达时，`connect()` 会一直重试（`retryStrategy`），
 *   不设上限就把调用方永远挂住。旁路能力（限流、预扣）绝不能拖死主链路。
 */
export const REDIS_READY_TIMEOUT_MS = 2_000;

/**
 * 等到客户端可发命令。
 *
 * @returns 已就绪的客户端
 * @throws 超时或连接失败时抛错，由调用方决定降级策略（限流放行 / 预扣留待 TTL）
 */
export async function waitForRedisReady(
  client: WaitableRedis,
  timeoutMs: number = REDIS_READY_TIMEOUT_MS,
): Promise<WaitableRedis> {
  if (client.status === 'ready') return client;

  /** 等 `ready` 事件；超时则 reject。监听器必须清理，否则每次调用都多一个泄漏的 listener。 */
  const waitReady = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`redis 就绪超时（${timeoutMs}ms，status=${client.status}）`));
    }, timeoutMs);
    timer.unref?.();

    const onReady = (): void => {
      cleanup();
      resolve();
    };
    const onEnd = (): void => {
      cleanup();
      reject(new Error('redis 连接已关闭'));
    };
    function cleanup(): void {
      clearTimeout(timer);
      client.removeListener('ready', onReady);
      client.removeListener('end', onEnd);
    }

    client.once('ready', onReady);
    client.once('end', onEnd);
  });

  /**
   * 主动发起连接。
   * `connect()` 在已处于 connecting/connect/ready 时会 reject
   * 「Redis is already connecting/connected」—— 那不是错误，交给事件等待即可。
   */
  if (client.status === 'wait' || client.status === 'close' || client.status === 'end') {
    client.connect().catch(() => undefined);
  }

  await waitReady;
  return client;
}
