import { AGENT_RUN_LOCK_DURATION_MS, getEnv, QUEUE_NAMES } from '@orbit/config';
import { prisma } from '@orbit/db';
import { type Job, Worker } from 'bullmq';
import { logger } from './logger.js';
import { type AgentRunJob, agentRunProcessor, reapOrphanedRun } from './processors/agent-run.js';
import { type BillingRunJob, billingRunProcessor } from './processors/billing-run.js';
import {
  type DocumentIngestJob,
  documentIngestProcessor,
  getStorage,
} from './processors/document-ingest.js';
import { type UsageRollupJob, usageRollupProcessor } from './processors/usage-rollup.js';
import { type WebhookDeliverJob, webhookDeliverProcessor } from './processors/webhook-deliver.js';
import { closeQueues, connection, getQueue } from './queues.js';
import { settleQuotaHold } from './quota-hold.js';

/**
 * Worker 入口。
 *
 * 设计取舍：
 * - 所有队列跑在**同一个进程**里，靠 concurrency 区分。小规模下这样运维最简单；
 *   队列积压时按队列拆成独立进程（每个进程只跑一个 Worker）即可水平扩展，
 *   代码层面无需改动——processor 都是无状态的。
 * - 每个 Worker 的 concurrency 按任务特性设置：
 *     document-ingest 是 IO + CPU 混合（解析/切分），给 4；
 *     agent-run 是长时间等待上游，给 8；
 *     webhook-deliver 是纯网络 IO，给 16；
 *     usage-rollup 是重 SQL，给 1（避免多个汇总任务互相锁表）。
 */

const env = getEnv();

const workers: Worker[] = [];

/** BullMQ 事件统一挂日志，便于观察重试与失败 */
function attachEvents<T>(worker: Worker<T>, queueName: string): void {
  worker.on('completed', (job: Job<T>) => {
    logger.info({ queue: queueName, jobId: job.id, attempts: job.attemptsMade }, 'job completed');
    void settleQuotaHold(
      job as Job<{ tenantId: string; quotaHoldTokens?: number; quotaHoldKey?: string }>,
      false,
    );
  });

  worker.on('failed', (job: Job<T> | undefined, error: Error) => {
    const attemptsMade = job?.attemptsMade ?? 0;
    const maxAttempts = job?.opts.attempts ?? 1;
    const isFinal = attemptsMade >= maxAttempts;
    const logFn = isFinal ? logger.error : logger.warn;
    logFn.call(
      logger,
      {
        queue: queueName,
        jobId: job?.id,
        attemptsMade,
        maxAttempts,
        final: isFinal,
        err: error.message,
      },
      isFinal ? 'job failed permanently' : 'job failed, will retry',
    );

    /**
     * ⚠️ **agent-run 最终失败时必须清理孤儿运行（第十三轮 P1-5）。**
     *
     *   `agent-run` 的队列配置是 `attempts: 1`（不自动重试）。
     *   若 `failRun` 的 4 次重试（约 3.5s）也没能把状态写进去
     *   （数据库中断超过这个窗口），job 就此结束，而 run **仍是 RUNNING**：
     *   前端永远转圈、费用已产生、没有任何机制会再碰它。
     *
     *   这里是最后一个还知道 runId 的地方 —— job.data 里带着它。
     */
    if (queueName === QUEUE_NAMES.AGENT_RUN && isFinal && job) {
      const data = job.data as AgentRunJob;
      // 不 await：failed 回调是同步的，也不该阻塞队列消费
      void reapOrphanedRun({
        runId: data.runId,
        tenantId: data.tenantId,
        reason: `Worker 未能写入终态：${error.message}`,
      });
    }

    // 最终失败才释放预扣。还会重试时留着，避免重试窗口里再放进新请求。
    if (isFinal && job) {
      void settleQuotaHold(
        job as Job<{ tenantId: string; quotaHoldTokens?: number; quotaHoldKey?: string }>,
        true,
      );
    }
  });

  worker.on('error', (error: Error) => {
    logger.error({ queue: queueName, err: error.message }, 'worker error');
  });

  // stalled：任务被 worker 领取后进程崩溃，BullMQ 会重新入队
  worker.on('stalled', (jobId: string) => {
    logger.warn({ queue: queueName, jobId }, 'job stalled, will be retried');
  });
}

async function main(): Promise<void> {
  /**
   * 存储驱动在连接数据库与注册消费者之前构造（而不是第一条文档任务到来时）：
   * 驱动名拼错 / 生产缺 S3 配置 / 生产 local 未声明共享卷 → 进程直接起不来，
   * 而不是先连库或把之后每一条文档任务都烧成 FAILED。
   */
  logger.info({ storage: getStorage().constructor.name }, '对象存储就绪');

  // 启动自检：连不上库就别开始消费任务，否则会把所有任务烧成失败
  await prisma.$queryRaw`SELECT 1`;
  logger.info('数据库连接正常');

  const documentWorker = new Worker<DocumentIngestJob>(
    QUEUE_NAMES.DOCUMENT_INGEST,
    documentIngestProcessor,
    { connection, concurrency: 4, lockDuration: 300_000 },
  );
  attachEvents(documentWorker, QUEUE_NAMES.DOCUMENT_INGEST);
  workers.push(documentWorker);

  const agentWorker = new Worker<AgentRunJob>(QUEUE_NAMES.AGENT_RUN, agentRunProcessor, {
    connection,
    concurrency: 8,
    lockDuration: AGENT_RUN_LOCK_DURATION_MS,
  });
  attachEvents(agentWorker, QUEUE_NAMES.AGENT_RUN);
  workers.push(agentWorker);

  const webhookWorker = new Worker<WebhookDeliverJob>(
    QUEUE_NAMES.WEBHOOK_DELIVER,
    webhookDeliverProcessor,
    { connection, concurrency: 16, lockDuration: 60_000 },
  );
  attachEvents(webhookWorker, QUEUE_NAMES.WEBHOOK_DELIVER);
  workers.push(webhookWorker);

  const usageWorker = new Worker<UsageRollupJob>(QUEUE_NAMES.USAGE_ROLLUP, usageRollupProcessor, {
    connection,
    concurrency: 1,
    lockDuration: 180_000,
  });
  attachEvents(usageWorker, QUEUE_NAMES.USAGE_ROLLUP);
  workers.push(usageWorker);

  // 每小时汇总一次用量。repeat 任务由 BullMQ 的调度器负责，进程重启不会丢。
  await getQueue(QUEUE_NAMES.USAGE_ROLLUP).upsertJobScheduler(
    'hourly-usage-rollup',
    { pattern: '5 * * * *' }, // 每小时的第 5 分钟，避开整点高峰
    { name: 'hourly-rollup', data: {} },
  );

  const billingWorker = new Worker<BillingRunJob>(QUEUE_NAMES.BILLING_RUN, billingRunProcessor, {
    connection,
    // 出账是重 SQL + 逐租户循环，并发 1 避免锁竞争
    concurrency: 1,
    lockDuration: 600_000,
  });
  attachEvents(billingWorker, QUEUE_NAMES.BILLING_RUN);
  workers.push(billingWorker);

  // 每月 1 日凌晨 03:17 出上月账单。
  // 为什么不是 00:00：整点是其他定时任务与国际结算高峰，错峰能避免竞争；
  // 为什么选 1 号：上一月的 usage_daily 已完整（rollup 每小时跑，最迟 1 号 01:00 完成）。
  await getQueue(QUEUE_NAMES.BILLING_RUN).upsertJobScheduler(
    'monthly-billing',
    { pattern: '17 3 1 * *' },
    { name: 'monthly-billing', data: {} },
  );

  /**
   * ⚠️ **试用到期降级必须每天跑，不能只在每月 1 号（第十四轮）。**
   *
   *   月度出账任务里顺带做降级是不够的：试用到期是**任意日期**发生的，
   *   若只在 1 号处理，一个 5 号到期的试用会多享受近一个月免费额度。
   *
   *   这里单独挂一个每日任务，复用同一个队列（都属订阅/账务生命周期）。
   *   时间选 04:07 —— 避开出账（03:17）与整点高峰，且错开 rollup 的 5 分。
   *
   *   幂等：`downgradeExpiredTrials` 只处理 TRIALING + 已过期的行，
   *   一天跑多次也不会重复降级。
   */
  await getQueue(QUEUE_NAMES.BILLING_RUN).upsertJobScheduler(
    'daily-trial-expiry',
    { pattern: '7 4 * * *' },
    { name: 'daily-trial-expiry', data: { onlyTrialExpiry: true } },
  );

  logger.info(
    { queues: Object.values(QUEUE_NAMES), env: env.NODE_ENV },
    'orbit worker 已启动，开始消费队列',
  );
}

/**
 * 关闭总超时。
 *
 * 与 api 的差异：worker 的任务可能跑很久（文档解析 + 嵌入可达数分钟）。
 * 如果无限等待，容器编排会在宽限期后 SIGKILL，正在写的 chunks 可能留下半截数据。
 *
 * 折中：
 *   - 给一个**明确的上限**（比编排宽限略小），到点强制退出；
 *   - 提前取消的任务会由 BullMQ 重新投递（stalled 检测），不会永久丢失。
 *
 * 这个取舍比「永远等着」安全：强杀至少是可预期的，无限等待会让整个部署卡死。
 */
const WORKER_SHUTDOWN_TIMEOUT_MS = 60_000;

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal, timeoutMs: WORKER_SHUTDOWN_TIMEOUT_MS }, 'worker 正在关闭');

  const watchdog = setTimeout(() => {
    logger.error(
      { timeoutMs: WORKER_SHUTDOWN_TIMEOUT_MS },
      'worker 关闭超时，强制退出（在途任务将由 BullMQ 重新投递）',
    );
    process.exit(1);
  }, WORKER_SHUTDOWN_TIMEOUT_MS);
  watchdog.unref();

  // close() 会等待当前任务完成（不强制中断），避免半途写坏数据
  await Promise.all(workers.map((worker) => worker.close().catch(() => undefined)));
  await closeQueues();
  await connection.quit().catch(() => undefined);
  await prisma.$disconnect();

  clearTimeout(watchdog);
  logger.info('worker 已关闭');
  process.exit(0);
}

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdown(signal);
  });
}

process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'worker 未捕获异常，退出');
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'worker 未处理的 Promise 拒绝');
});

main().catch((error: unknown) => {
  logger.fatal({ err: error }, 'worker 启动失败');
  process.exit(1);
});
