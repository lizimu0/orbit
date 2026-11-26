import { getEnv, QUEUE_NAMES, type QueueName } from '@orbit/config';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { logger } from './logger.js';

/**
 * API 侧的队列生产者。
 *
 * 与 worker 的 queues.ts 不同：
 *   - worker 需要消费（Worker 实例 + 长连接阻塞读）
 *   - api 只需要投递（Queue 实例）
 *
 * 但**队列名与默认 job options 必须一致**，否则会出现
 * 「api 写进 A 队列、worker 从 B 队列读」这类低级错误。
 * 队列名来自 @orbit/config，是单一真相来源。
 */

const env = getEnv();

let connection: Redis | null = null;

function getConnection(): Redis {
  if (connection) return connection;

  connection = new Redis(env.REDIS_URL, {
    // Queue 生产者不需要 maxRetriesPerRequest=null（那是 Worker 的要求），
    // 但保持与 worker 一致可避免连接参数差异带来的调试困惑
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
  });

  connection.on('error', (error: Error) => {
    logger.warn({ err: error.message }, 'API 队列 Redis 连接异常');
  });

  return connection;
}

const queues = new Map<QueueName, Queue>();

export function getQueue(name: QueueName): Queue {
  const existing = queues.get(name);
  if (existing) return existing;

  const created = new Queue(name, {
    connection: getConnection(),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: { count: 1_000, age: 24 * 3600 },
      removeOnFail: { count: 5_000, age: 7 * 24 * 3600 },
    },
  });

  queues.set(name, created);
  return created;
}

/** 优雅关闭：进程退出时调用，否则 Node 不会退出 */
export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((queue) => queue.close().catch(() => undefined)));
  queues.clear();

  if (connection) {
    const current = connection;
    connection = null;
    if (current.status === 'ready' || current.status === 'connect') {
      await current.quit().catch(() => undefined);
    } else {
      current.disconnect();
    }
  }
}

export { QUEUE_NAMES };
