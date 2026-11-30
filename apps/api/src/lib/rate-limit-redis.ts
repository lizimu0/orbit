import { getEnv, waitForRedisReady } from '@orbit/config';
import { Redis } from 'ioredis';
import { logger } from './logger.js';

/**
 * 限流用的 Redis 客户端。
 *
 * 为什么单独一个实例而不是复用队列连接：
 *   1. BullMQ 要求 `maxRetriesPerRequest: null`（阻塞式读取），
 *      而限流需要**快速失败**——Redis 慢时应该降级放行，而不是让请求挂住。
 *   2. 限流是高频操作（每个请求一次），与队列的流量特征完全不同；
 *      分开连接可以独立配置超时与重连策略。
 *
 * ⚠️ 降级策略见 rate-limit.ts：Redis 不可用时**放行**而不是拒绝。
 *    「限流器挂了就拒绝所有请求」是最糟糕的可用性设计——
 *    会把一次 Redis 抖动放大成全站 100% 故障。
 */

let client: Redis | null = null;

export function getRateLimitRedis(): Redis {
  if (client) return client;

  const env = getEnv();

  client = new Redis(env.REDIS_URL, {
    // 限流必须快速失败：连不上就不要一直重试
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
    // 连接超时要短：Redis 不可达时，每次请求都等 2s 等于全站变慢 2s
    connectTimeout: 1_000,
    // 命令超时同样要短。1s 太长——压测时观察到 800~1000ms 的响应延迟，
    // 全部来自「等 Redis 超时」。限流是旁路能力，不该拖慢主链路。
    commandTimeout: 300,
    lazyConnect: true,
    // 重连间隔指数退避，上限 30s：避免 Redis 长时间不可用时疯狂重连
    retryStrategy: (times) => Math.min(times * 500, 30_000),
    // 不要在重连期间让命令排队（否则请求会堆积）
    enableOfflineQueue: false,
  });

  client.on('error', (error: Error) => {
    // 限流连接错误不能是 error 级别——Redis 抖动时日志会被淹没。
    // ⚠️ 必须用 error.message 之外的兜底：某些 ioredis 错误 message 为空，
    //    打印空字符串会让排障时完全无从下手。
    const detail = error?.message || error?.name || String(error) || '未知连接错误';
    logger.warn({ err: detail }, '限流 Redis 连接异常（将降级为放行）');
  });

  client.on('ready', () => {
    logger.info('限流 Redis 已就绪');
  });

  /**
   * ⚠️ **创建后立刻补一次 connect()。**
   *
   *   `lazyConnect: true` + `enableOfflineQueue: false` 的组合意味着：
   *   在连接建立之前发出的每条命令都会**立即抛错**
   *   （「Stream isn't writeable and enableOfflineQueue options is false」），
   *   而不是排队等连接。
   *
   *   这个客户端的所有调用方（限流、配额预扣）都把错误当作
   *   「Redis 不可用」而降级 —— 于是一次冷启动会让**第一批请求**
   *   全部按降级路径处理：限流不计数、配额预扣不生效。
   *   实测症状：worker 在任务结束时报「释放配额预扣失败」，
   *   文档入库的 token 预扣只能等 15 分钟 TTL 回收。
   *
   *   提前发起连接把这段窗口缩到一个建连往返（毫秒级），
   *   且 `retryStrategy` 会在失败后继续重连，不会因此永远不可用。
   */
  client.connect().catch(() => undefined);

  return client;
}

/**
 * 等到连接**真正 ready** 再发命令。
 *
 * ⚠️ 实测走了两步才写对：
 *   1. 只 `connect()` → 仍失败，`connect()` 只**发起**建连，
 *      而 `enableOfflineQueue: false` 要求 status=ready 才放行命令。
 *   2. 现在用 `@orbit/config` 的 `waitForRedisReady()`（等 ready 事件 + 超时）。
 *
 *   未就绪的后果：`INCRBY` 被拒 → 配额预扣退化成 noop（并发超额窗口重开）；
 *   释放被拒 → 预扣 token 白占 15 分钟（实测日志 tokens=2204）。
 */
export async function getReadyRateLimitRedis(): Promise<Redis> {
  const redis = getRateLimitRedis();
  await waitForRedisReady(redis);
  return redis;
}

/** 关闭连接（进程退出时调用） */
export async function closeRateLimitRedis(): Promise<void> {
  if (!client) return;
  const current = client;
  client = null;

  if (current.status === 'ready' || current.status === 'connect') {
    await current.quit().catch(() => undefined);
  } else {
    current.disconnect();
  }
}

/** 测试注入用 */
export function __setRateLimitRedisForTests(next: Redis | null): void {
  client = next;
}
