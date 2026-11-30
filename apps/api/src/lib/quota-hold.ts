import {
  QUOTA_HOLD_KEY_PREFIX,
  QUOTA_HOLD_RELEASE_LUA,
  QUOTA_HOLD_TTL_SECONDS,
} from '@orbit/config';
import { AppError } from './errors.js';
import { logger } from './logger.js';
import { type AssertQuotaOptions, assertQuota } from './quota.js';
import { getReadyRateLimitRedis } from './rate-limit-redis.js';

/**
 * 配额在途预扣。
 *
 * ── 为什么不能只读数据库 ──
 *
 *   `assertQuota` 读的是已经落库的用量。两个请求同时读到「还没用完」，
 *   会一起放行，额度在并发下不是硬限制。
 *
 *   这里先对 Redis 原子 INCR，再用「已落库 + 在途」判断。
 *   超限则立刻 DECR 并返回 402。调用方结束时必须 `release()`。
 *
 * ── Redis 挂了怎么办 ──
 *
 *   退回只读检查并放行预扣。和限流同一取舍：Redis 抖动不能把全部模型调用打成 402。
 *   这段时间并发超额的窗口会重新打开，日志里会留下警告。
 *
 * ── 谁负责释放 ──
 *
 *   同步问答在请求结束时释放（用量已经写入）。
 *   异步的 Agent / 文档入库把数量放进 job，由 worker 在任务结束时释放。
 *   进程崩溃没释放的，靠 15 分钟 TTL 回收。
 */

export interface QuotaHold {
  /** 本次实际占住的 token 数。0 表示没有占 Redis（降级或估算为 0）。 */
  readonly tokens: number;
  /**
   * 预扣所在的 Redis 键（`orbit:quota:hold:<tenant>:YYYYMM`）。
   *
   * ⚠️ 异步任务（文档入库 / Agent 运行）**必须把它随 job 传下去**：
   *   预扣在 API 入队时按当时账期计算，而释放发生在 worker 任务结束时。
   *   两者跨月（例：1/31 入队、2/1 完成）时，worker 若按"当前时间"重算键，
   *   会 DECR 一个不存在的键 → 原预扣只能等 15 分钟 TTL 回收，额度被假占用。
   */
  readonly key: string;
  release(): Promise<void>;
}

const noopHold = (tokens = 0, key = ''): QuotaHold => ({
  tokens,
  key,
  release: async () => undefined,
});

export function quotaHoldKey(tenantId: string, now: Date): string {
  const month = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return `${QUOTA_HOLD_KEY_PREFIX}${tenantId}:${month}`;
}

async function releaseHold(key: string, tokens: number): Promise<void> {
  if (tokens <= 0) return;
  try {
    /**
     * ⚠️ 必须用 getReadyRateLimitRedis()，不能用 getRateLimitRedis()。
     *
     *   `enableOfflineQueue: false` 下，status 非 ready 时命令立刻被拒，
     *   而 `connect()` 只"发起"连接 —— 直接 eval 仍有很大概率撞上未就绪窗口。
     *   后果是 API 侧预扣释放不掉，只能等 15 分钟 TTL，额度被假占用。
     */
    const redis = await getReadyRateLimitRedis();
    await redis.eval(QUOTA_HOLD_RELEASE_LUA, 1, key, String(tokens));
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error), key, tokens },
      '释放配额预扣失败，将等待 TTL 回收',
    );
  }
}

/**
 * 占住本次估算的 token，并做包含在途量的额度检查。
 * 运行次数仍只看已创建的 run（那一步在创建 run 的事务里）。
 */
export async function holdQuota(
  tenantId: string,
  estimatedTokens: number,
  now: Date = new Date(),
  /**
   * 透传给 `assertQuota` 的选项。
   *
   * ⚠️ 续跑（审批通过后接着跑）必须传 `checkRunCount: false`：
   *   它不新建 run，检查 `runsPerMonth` 等于凭空扣一个运行名额。
   */
  options: AssertQuotaOptions = {},
): Promise<QuotaHold> {
  const checkRunCount = options.checkRunCount ?? true;
  const tokens = Math.max(0, Math.ceil(estimatedTokens));
  if (tokens === 0) {
    await assertQuota(tenantId, 0, now, { checkRunCount });
    return noopHold();
  }

  const key = quotaHoldKey(tenantId, now);
  try {
    /**
     * 同上：必须先等到 ready。
     * 否则 `INCRBY` 撞上未就绪窗口 → 被拒 → 整个 hold 退化成 noop，
     * 并发超额的窗口重新打开（这正是预扣要解决的问题）。
     */
    const redis = await getReadyRateLimitRedis();
    const held = Number(await redis.incrby(key, tokens));
    const ttl = await redis.ttl(key);
    if (ttl < 0) {
      await redis.expire(key, QUOTA_HOLD_TTL_SECONDS);
    }
    try {
      await assertQuota(tenantId, tokens, now, { heldTokens: held, checkRunCount });
    } catch (error) {
      await releaseHold(key, tokens);
      throw error;
    }
    let released = false;
    return {
      tokens,
      key,
      async release() {
        if (released) return;
        released = true;
        await releaseHold(key, tokens);
      },
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.warn(
      { err: error instanceof Error ? error.message : String(error), tenantId },
      '配额预扣 Redis 不可用，退回只读检查',
    );
    await assertQuota(tenantId, tokens, now, { checkRunCount });
    return noopHold();
  }
}
