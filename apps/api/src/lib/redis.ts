import { Redis } from 'ioredis';
import { env } from './env.js';
import { logger } from './logger.js';

/**
 * Redis 单例（懒连接）。
 *
 * 用途：/readyz 健康检查、限流计数（可选）、后续的缓存与幂等锁。
 * 必须是模块级单例——每次请求 new 一个客户端会瞬间打满 Redis 的连接数。
 *
 * lazyConnect: true 表示首次命令时才建连；这样即使 Redis 暂时不可用，
 * API 进程也能起来（由 /readyz 报 503），而不是启动即崩溃。
 */

let client: Redis | null = null;

export function getRedis(): Redis {
  if (client) return client;

  client = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 2_000,
    retryStrategy: (times) => Math.min(times * 200, 2_000),
  });

  client.on('error', (error: Error) => {
    // 连接失败不要刷屏：只在 warn 级别记录，健康检查负责暴露状态
    logger.warn({ err: error.message }, 'redis 连接异常');
  });

  return client;
}

/**
 * Ping 探活，供 /readyz 使用。
 * 超时 2s：健康检查不能自己把请求拖死；失败返回 false 而不是抛错。
 */
export async function pingRedis(timeoutMs = 2_000): Promise<boolean> {
  const redis = getRedis();
  try {
    const ping = redis.ping();
    const result = await Promise.race([
      ping,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('redis ping 超时')), timeoutMs).unref(),
      ),
    ]);
    return result === 'PONG';
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error) },
      'redis ping 失败',
    );
    return false;
  }
}

/** 优雅关闭：在 main.ts 的 shutdown 流程里调用 */
export async function closeRedis(): Promise<void> {
  if (!client) return;
  const current = client;
  client = null;
  try {
    if (current.status === 'ready' || current.status === 'connect') {
      await current.quit();
    } else {
      current.disconnect();
    }
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error) },
      '关闭 redis 连接时出错',
    );
  }
}
