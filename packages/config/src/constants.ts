/**
 * 平台级常量。集中在这里，避免魔法数字散落各处。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** API 版本前缀 */
export const API_PREFIX = '/v1';

/** 平台支持的套餐档位（与 Prisma PlanTier 对齐） */
export const PLAN_TIERS = ['FREE', 'PRO', 'TEAM', 'ENTERPRISE'] as const;
export type PlanTierName = (typeof PLAN_TIERS)[number];

/** 配额维度键，与 Plan.limits 的 JSON 结构对应 */
export const QUOTA_KEYS = [
  'seats',
  'projects',
  'kbBytes',
  'llmTokensPerMonth',
  'runsPerMonth',
  'rateLimitPerMin',
  'retentionDays',
] as const;
export type QuotaKey = (typeof QUOTA_KEYS)[number];

/**
 * 配额在途预扣的 Redis 键前缀。
 *
 * api 在调用模型前 INCR，worker 在任务结束时 DECR。
 * 两边必须用同一串，否则预扣永远释放不掉，额度会被假占用到 TTL。
 */
export const QUOTA_HOLD_KEY_PREFIX = 'orbit:quota:hold:';

/** 预扣最长保留 15 分钟。进程崩溃时靠它回收，而不是永久占着额度。 */
export const QUOTA_HOLD_TTL_SECONDS = 15 * 60;

/**
 * 释放预扣：减去本次占用量，减到 0 就删键。
 * 不允许减成负数（重复释放时保持 0）。
 */
export const QUOTA_HOLD_RELEASE_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local amount = tonumber(ARGV[1])
local next = current - amount
if next < 0 then next = 0 end
if next == 0 then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], tostring(next), 'KEEPTTL')
end
return next
`;

/**
 * 本地对象存储的目录名（相对**仓库根**，不是进程 cwd）。
 *
 * ⚠️ 为什么必须共享一个解析函数：
 *
 *   api 与 worker 都写过 `process.env.STORAGE_DIR ?? join(process.cwd(), '.data', 'storage')`。
 *   但 `pnpm dev` 经 turbo 启动时 cwd 分别是 `apps/api` 与 `apps/worker` ——
 *   于是 api 把文件写进 `apps/api/.data/storage`，worker 去 `apps/worker/.data/storage` 找。
 *
 *   后果是**上传成功、入库永远失败**（document.status=FAILED，
 *   原因「对象存储中找不到文件」）。而生产容器里两边 cwd 恰好相同（/app），
 *   所以这个 bug 只在本机 `pnpm dev` 复现 —— 恰是最常用的开发路径。
 *
 *   两边各自 `join(cwd, ...)` 都是"看起来对"的写法，只有把目录解析集中到这里、
 *   并**锚定到仓库根**（而不是任意进程的 cwd）才能真的对齐。
 */
export const DEFAULT_STORAGE_SUBDIR = ['.data', 'storage'] as const;

/**
 * 从**仓库根**解析本地存储目录。
 *
 * ── ⚠️ 为什么不接受调用方传 `import.meta.url`（第一版写错过）──
 *
 *   第一版签名是 `resolveStorageDir(moduleUrl)`，让调用方传自己的 `import.meta.url`。
 *   实测立刻踩坑：`apps/api/src/lib/storage.ts` 位于 `<repo>/apps/api/src/lib`，
 *   上溯 3 层得到的是 **`apps/`** 而不是仓库根 → 文件落到 `apps/.data/storage`。
 *
 *   worker 那边 `apps/worker/src/processors` 上溯 3 层**恰好也是 `apps/`**，
 *   两边碰巧对齐，所以入库能跑通 —— 但目录位置是错的，
 *   而且这种"碰巧对齐"完全取决于两个文件的目录深度，改动任一目录层级就会再次错位。
 *
 *   现在改为**在本模块内**锚定：`@orbit/config` 的源码/产物位置是固定的
 *   （`<repo>/packages/config/src|dist`），与任何调用方的深度无关。
 *   调用方不需要、也无法传错路径。
 *
 * ── STORAGE_DIR ──
 *
 *   显式配置优先（生产容器用 `/app/.data/storage`）。留空则按仓库根推导。
 */
export function resolveStorageDir(): string {
  const configured = process.env.STORAGE_DIR;
  if (configured && configured.trim().length > 0) return configured;
  /**
   * 本文件位于 `<repo>/packages/config/src/constants.ts`；
   * 构建产物位于 `<repo>/packages/config/dist/*.js`。
   * 两种情况到仓库根都是上溯 3 层（src/dist → config → packages → <repo>）。
   */
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', '..', '..', ...DEFAULT_STORAGE_SUBDIR);
}

/** 队列名，api 与 worker 共用，改名会破坏在途任务 */
export const QUEUE_NAMES = {
  DOCUMENT_INGEST: 'document-ingest',
  AGENT_RUN: 'agent-run',
  WEBHOOK_DELIVER: 'webhook-deliver',
  USAGE_ROLLUP: 'usage-rollup',
  BILLING_RUN: 'billing-run',
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** Cookie 名 */
export const COOKIE_NAMES = {
  ACCESS: 'orbit_at',
  REFRESH: 'orbit_rt',
  TENANT: 'orbit_tid',
} as const;

/** 请求头 */
export const HEADERS = {
  REQUEST_ID: 'x-request-id',
  TENANT_ID: 'x-tenant-id',
  IDEMPOTENCY_KEY: 'idempotency-key',
} as const;

/** Webhook 事件类型（对外契约，谨慎变更） */
export const WEBHOOK_EVENTS = [
  'run.queued',
  'run.succeeded',
  'run.failed',
  'document.indexed',
  'document.failed',
  'usage.threshold_reached',
  'subscription.updated',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/**
 * 平台统一的向量维度。
 *
 * 必须与以下三处保持一致（ADR-013）：
 *   1. prisma schema 的 `vector(1536)`
 *   2. SQL 里的 `app.embedding_dimensions()`
 *   3. knowledge_bases 的 CHECK 约束
 *
 * 为什么固定：pgvector 的 HNSW 索引要求维度固定，无维度列无法建索引，
 * 检索会退化为全表扫描。
 *
 * 为什么提到 config 共享：此前 worker 与 api 各有一份字面量，
 * 改一处漏一处会导致「入库 1536、查询 1024」这种静默错误
 * —— 向量维度不匹配时相似度计算完全无意义，但不会报错。
 */
export const PLATFORM_EMBEDDING_DIMENSIONS = 1536;

/**
 * 一次 Agent 运行的保守 token 估算下限（用于配额前置校验）。
 *
 * ⚠️ 为什么放在共享常量里而不是各路由各写一份：
 *   「发起运行」(`POST /runs`) 与「审批后续跑」(`POST /runs/:id/approval`)
 *   都必须用同一个下限。两处各写 `2_000` 时，改一处漏一处的后果是
 *   **两条路径的额度口径不一致** —— 续跑那条更宽松，
 *   而续跑恰恰是真正花钱的那一段（审批节点之后往往才是昂贵的下游步骤）。
 */
export const RUN_ESTIMATED_TOKENS = 2_000;

/**
 * `agent-run` worker 的 BullMQ 锁租期（毫秒）。
 *
 * ⚠️ **必须与 `apps/worker/src/main.ts` 的 Worker 配置同源。**
 *
 *   这个值不只影响"什么时候续锁"，它还决定了**stalled 重投的最早时刻**：
 *   BullMQ 判定 job 失联后（锁过期 + stalledInterval 检测），才会把同一个
 *   job 重新投递。而 `agent-run.ts` 的认领逻辑要用"startedAt 距今多久"
 *   来判断这次重投是不是崩溃遗留 —— 那个判据必须**基于真实锁租期**推导，
 *   不能拍脑袋写个 10 分钟。
 *
 *   实测过的错误（复审 P1）：
 *     锁租期 120s，但接管窗口写成 10 分钟。
 *     → job 在 ~2-3 分钟时被重投（锁过期后），而 run 的 startedAt 才过了 3 分钟，
 *       没有超过 10 分钟阈值 → **认领失败 → 重投白跑 → run 永久停在 RUNNING**。
 *     讽刺的是：这个"修 P1-6 的补丁"引入了新的卡死路径。
 */
export const AGENT_RUN_LOCK_DURATION_MS = 120_000;

/**
 * 判定"这次重投是否可以接管 RUNNING"的阈值（毫秒）。
 *
 * ── 判据应该是「锁已过期」，而不是「开始时间很早」──
 *
 *   BullMQ 重投一个 stalled job 的必要条件是**锁已过期**：
 *
 *     t0                  worker 认领，写 startedAt 并开始续锁
 *     t0 + lockDuration   锁过期（worker 没续上 = 已崩溃/被隔离）
 *     之后                经一次 stalled 检测（默认 30s）被重新投递
 *
 *   所以「重投到达时，run.startedAt 至少已经过了 lockDuration」是**必然成立**的。
 *   用 `startedAt < now - lockDuration` 作判据即可，多留的余量毫无必要。
 *
 * ⚠️ 实测教训（我在这一个参数上错了三次）：
 *   1. 写死 10 分钟 —— 真实重投在 2~3 分钟，合法重投全被挡住，run 永久 RUNNING
 *   2. 改成 2 倍锁租期（4 分钟）—— 3 分钟的重投仍然接不住
 *   3. 改成 lockDuration + 2 × stalledInterval（3 分钟）—— 3.5 分钟能过，
 *      但**边界仍在赌**：只要重投恰好早于阈值一点，就又是一次卡死
 *
 *   现在直接取 **lockDuration 本身**：
 *     · 锁一旦过期，BullMQ 才可能重投 —— 所以这是"必然已过"的下界
 *     · 只有 `startedAt + lockDuration <= now` 才认领，
 *       而这个条件在重投到达时**一定**成立
 *   不用再加任何余量：加了会让"刚好过期就重投"的正常情形落空。
 */
export const AGENT_RUN_STALE_AFTER_MS = AGENT_RUN_LOCK_DURATION_MS;
