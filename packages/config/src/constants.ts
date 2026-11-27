/**
 * 平台级常量。集中在这里，避免魔法数字散落各处。
 */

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
