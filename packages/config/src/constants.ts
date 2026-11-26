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
