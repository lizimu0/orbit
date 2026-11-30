import {
  getEnv,
  QUOTA_HOLD_KEY_PREFIX,
  QUOTA_HOLD_RELEASE_LUA,
  waitForRedisReady,
} from '@orbit/config';
import { Redis } from 'ioredis';
import { logger } from './logger.js';

/**
 * 释放 API 在入队前占住的配额。
 *
 * 必须和 `apps/api/src/lib/quota-hold.ts` 用同一把键、同一段 Lua。
 * 不复用 BullMQ 的连接：那条连接 `maxRetriesPerRequest` 为 null，
 * 一次 DECR 在 Redis 抖动时会把 worker 挂住。
 */

let client: Redis | null = null;

function redis(): Redis {
  if (client) return client;
  client = new Redis(getEnv().REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
    connectTimeout: 1_000,
    commandTimeout: 300,
    lazyConnect: true,
    enableOfflineQueue: false,
  });
  client.on('error', (error: Error) => {
    logger.warn({ err: error.message || error.name }, '配额预扣 Redis 连接异常');
  });

  /**
   * ⚠️ **必须显式 connect()。**
   *
   *   `lazyConnect: true` + `enableOfflineQueue: false`：连接就绪前发命令会立刻抛
   *   「Stream isn't writeable and enableOfflineQueue options is false」，
   *   不会排队等连接。
   *
   *   而本函数**只**在任务结束时被调用一次 —— 若那时连接还没建好，
   *   释放就必然失败。实测日志：
   *     WARN 释放配额预扣失败，将等待 TTL 回收
   *           err: "Stream isn't writeable and enableOfflineQueue options is false"
   *   即 API 预扣的那部分 token 要等 15 分钟 TTL 才回收，
   *   期间额度被假占用 —— 小套餐会直接表现为「明明没用多少却 402」。
   *
   *   提前建连把这个窗口缩到一个往返；retryStrategy 负责后续重连。
   */
  client.connect().catch(() => undefined);

  return client;
}

/**
 * 等到连接**真正 ready** 再发命令。
 *
 * ⚠️ 实测走了两步：
 *   1. 只 `connect()` → 仍失败，因为 `connect()` 只**发起**建连，
 *      `enableOfflineQueue: false` 要求 status=ready 才放行命令。
 *   2. 现在统一用 `@orbit/config` 的 `waitForRedisReady()`（等 ready 事件 + 超时）。
 *
 * 未就绪时释放失败会让 API 预扣的 token 白占 15 分钟 TTL。
 * 实测症状：一次文档入库后日志出现
 *   「释放配额预扣失败，将等待 TTL 回收」tokens=2204
 */
async function readyClient(): Promise<Redis> {
  await waitForRedisReady(redis());
  return redis();
}

export function quotaHoldKey(tenantId: string, now: Date = new Date()): string {
  const month = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return `${QUOTA_HOLD_KEY_PREFIX}${tenantId}:${month}`;
}

export async function releaseQuotaHold(
  tenantId: string,
  tokens: number | undefined,
  /** 预扣时使用的键；缺省时按当前账期重新计算（旧 job 兼容） */
  holdKey?: string,
): Promise<void> {
  if (!tokens || tokens <= 0) return;
  try {
    // ⚠️ 必须等 ready：只调 connect() 只是"发起"，命令仍会被拒
    const client = await readyClient();
    /**
     * ⚠️ **优先用 job 里带的 key，不要在这里按当前时间重算（P1）。**
     *
     *   `holdQuota()` 在 **API 侧入队的那一刻**按当时的账期 INCR 了一个键。
     *   而本函数在 **worker 任务结束时**才执行 —— 两者可能跨月：
     *
     *     1 月 31 日 23:59 入队 → 键是 `...:202601`
     *     2 月 1 日 00:01 完成 → 这里按 now 重算出 `...:202602`
     *     → DECR 打在一个**不存在**的键上（Lua 里 GET 得到 '0'，减完仍 0，直接 DEL）
     *     → 1 月的预扣永远留着，只能等 15 分钟 TTL 回收
     *
     *   代价：额度被假占用，小套餐表现为「明明没用多少却 402」。
     *   跨月那一夜所有在跑的长任务（文档入库、Agent 运行）都会这样。
     *
     *   修复：预扣时把键随 job 一起传下来，释放时用它。
     *   缺省参数保留旧行为，避免升级瞬间在途的旧 job 报错。
     */
    const key = holdKey ?? quotaHoldKey(tenantId);
    await client.eval(QUOTA_HOLD_RELEASE_LUA, 1, key, String(tokens));
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error), tenantId, tokens },
      '释放配额预扣失败，将等待 TTL 回收',
    );
  }
}

/** 成功，或重试已经用尽时释放。中途失败留着预扣，避免重试窗口里再放进新请求。 */
export async function settleQuotaHold(
  job: {
    data: { tenantId: string; quotaHoldTokens?: number; quotaHoldKey?: string };
    attemptsMade: number;
    opts: { attempts?: number };
  },
  failed: boolean,
): Promise<void> {
  const attempts = job.opts.attempts ?? 1;
  const lastAttempt = job.attemptsMade + 1 >= attempts;
  if (failed && !lastAttempt) return;
  await releaseQuotaHold(job.data.tenantId, job.data.quotaHoldTokens, job.data.quotaHoldKey);
}
