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

  /**
   * ⚠️ **必须显式 connect()。**
   *
   *   `lazyConnect: true` 时初始 status 是 `wait`，没人调 connect 就永远不建连。
   *   BullMQ 的 Queue 只把这条连接当作命令通道 —— 它**不会**替我们调 connect()，
   *   于是第一件入队动作（上传文档、触发 Agent 运行）会失败：
   *   接口返回 202 却永远没有任务被消费，且错误只体现在 Queue.add 的 reject 上。
   *
   *   这里放宽到整条进程生命周期：连不上就由 retryStrategy 继续重试，
   *   而不是让第一批入队永久失败。
   */
  connection.connect().catch(() => undefined);

  return connection;
}

const queues = new Map<QueueName, Queue>();

/**
 * 各队列的重试策略。
 *
 * ⚠️ **不能一律 attempts: 3。**
 *
 *   `agent-run` 没有步骤检查点：重试会从图的开头重新执行，
 *   前面已完成的 LLM / HTTP 调用**再扣一次费**，而且 persistStep
 *   每次都用新的随机 id 生成 idempotencyKey，去重完全失效。
 *
 *   实测后果：一次 stalled 或落库瞬时失败 → 同一批步骤跑两遍 → 双倍账单。
 *
 *   在引入步骤检查点之前，agent-run 必须 attempts: 1（失败即 FAILED，
 *   由用户决定是否重试）。
 *
 * 其他队列可以安全重试：
 *   - document-ingest：先删旧 chunk 再写，幂等（代价是重新付 embedding 费，
 *     但比"文档永远 FAILED"好）
 *   - webhook-deliver：接收方按 idempotencyKey 去重（我们自己发的签名里没有，
 *     但重投同一个 payload 是 webhook 的标准语义）
 *   - usage-rollup / billing-run：聚合与出账都按自然月幂等
 */
const RETRY_POLICY: Record<QueueName, { attempts: number; backoffMs: number }> = {
  'agent-run': { attempts: 1, backoffMs: 0 },
  'document-ingest': { attempts: 3, backoffMs: 2_000 },
  'webhook-deliver': { attempts: 5, backoffMs: 1_000 },
  'usage-rollup': { attempts: 3, backoffMs: 5_000 },
  'billing-run': { attempts: 3, backoffMs: 10_000 },
};

export function getQueue(name: QueueName): Queue {
  const existing = queues.get(name);
  if (existing) return existing;

  const policy = RETRY_POLICY[name] ?? { attempts: 1, backoffMs: 0 };

  const created = new Queue(name, {
    connection: getConnection(),
    defaultJobOptions: {
      attempts: policy.attempts,
      ...(policy.attempts > 1
        ? { backoff: { type: 'exponential' as const, delay: policy.backoffMs } }
        : {}),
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
