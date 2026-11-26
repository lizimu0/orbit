import { getEnv, QUEUE_NAMES, type QueueName } from '@orbit/config';
import { type JobsOptions, Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { logger } from './logger.js';

/**
 * 队列定义。
 *
 * 与 API 共用同一份连接配置与队列名（来自 @orbit/config），避免「API 往 A 队列写、
 * worker 从 B 队列读」这类低级错误。
 */

const env = getEnv();

/**
 * BullMQ 要求 worker 连接的 `maxRetriesPerRequest` 为 null，
 * 否则阻塞式取任务（BRPOPLPUSH）会在超时后抛错。Queue 侧同样复用这条连接更省资源。
 */
export const connection = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

connection.on('error', (error: Error) => {
  logger.warn({ err: error.message }, 'worker redis 连接异常');
});

/** 统一的默认任务选项：重试策略、退避、清理 */
export const defaultJobOptions: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 2_000 },
  removeOnComplete: { count: 1_000, age: 24 * 3600 },
  // 失败任务保留久一些，便于排障与手工重放
  removeOnFail: { count: 5_000, age: 7 * 24 * 3600 },
};

/** 各队列的定制选项（长任务需要更宽的重试窗口） */
const perQueueOptions: Record<QueueName, JobsOptions> = {
  [QUEUE_NAMES.DOCUMENT_INGEST]: {
    ...defaultJobOptions,
    attempts: 3,
    // 大文档嵌入可能跑几分钟，给足够时间
    backoff: { type: 'exponential', delay: 5_000 },
  },
  [QUEUE_NAMES.AGENT_RUN]: {
    ...defaultJobOptions,
    attempts: 2,
    // Agent 运行可能涉及外部副作用，重试要保守
  },
  [QUEUE_NAMES.WEBHOOK_DELIVER]: {
    ...defaultJobOptions,
    attempts: 8,
    backoff: { type: 'exponential', delay: 10_000 },
  },
  [QUEUE_NAMES.BILLING_RUN]: {
    ...defaultJobOptions,
    attempts: 5,
    // 出账是财务任务，失败重试要保守（幂等保证不会重复出账）
    backoff: { type: 'exponential', delay: 60_000 },
    removeOnComplete: { count: 100 },
  },
  [QUEUE_NAMES.USAGE_ROLLUP]: {
    ...defaultJobOptions,
    attempts: 5,
    // 重复任务不需要保留历史
    removeOnComplete: { count: 100 },
  },
};

function createQueue(name: QueueName): Queue {
  return new Queue(name, {
    connection,
    defaultJobOptions: perQueueOptions[name],
  });
}

const queues = new Map<QueueName, Queue>();

export function getQueue(name: QueueName): Queue {
  const existing = queues.get(name);
  if (existing) return existing;
  const created = createQueue(name);
  queues.set(name, created);
  return created;
}

/** 进程退出时关闭所有队列连接（否则 Node 不会退出） */
export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((queue) => queue.close().catch(() => undefined)));
  queues.clear();
}
