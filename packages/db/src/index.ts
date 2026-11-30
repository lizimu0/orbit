import { PrismaClient } from '@prisma/client';

/**
 * 全局 Prisma 客户端单例。
 *
 * 注意：**不要**直接用这个实例访问租户数据。
 * 所有租户级读写必须走 `withTenant()`（见 tenant-context.ts），
 * 否则 RLS 会抛错、或者（更糟）在 bypass 上下文里越权。
 */

declare global {
  // eslint-disable-next-line no-var
  var __orbit_prisma: PrismaClient | undefined;
}

function createClient(): PrismaClient {
  /**
   * 运行时连接串。
   *
   * ⚠️ 这是多租户隔离能否生效的**关键开关**。
   *
   * `DATABASE_URL` 通常是表 owner（甚至是超级用户），而 PostgreSQL 的
   * RLS 对 owner/超级用户**不生效** —— 用它连接时，所有租户数据对应用
   * 完全可见，隔离只剩应用层「自觉」过滤 tenant_id。
   *
   * `RUNTIME_DATABASE_URL` 指向 apply-sql 创建的非特权角色（NOSUPERUSER
   * NOBYPASSRLS），用它连接时 RLS 才真正成为数据库层的强制约束。
   *
   * 生产环境**必须**配置；缺失时启动即失败，而不是静默降级成超级用户连接
   * —— 后者是一个不会有任何报错的安全漏洞。
   */
  const runtimeUrl = process.env.RUNTIME_DATABASE_URL;

  if (process.env.NODE_ENV === 'production' && !runtimeUrl) {
    throw new Error(
      '生产环境必须配置 RUNTIME_DATABASE_URL（非特权角色连接串）。\n' +
        '用 DATABASE_URL 连接会绕过 RLS，导致多租户隔离失效。\n' +
        '见 docs/06-security-and-compliance.md。',
    );
  }

  const client = new PrismaClient({
    // 开发环境允许退回 DATABASE_URL（本地单租户调试方便），
    // 生产环境已在上面强制要求。
    ...(runtimeUrl ? { datasourceUrl: runtimeUrl } : {}),
    log:
      process.env.NODE_ENV === 'development'
        ? [
            { emit: 'event', level: 'query' },
            { emit: 'stdout', level: 'warn' },
            { emit: 'stdout', level: 'error' },
          ]
        : [
            { emit: 'stdout', level: 'warn' },
            { emit: 'stdout', level: 'error' },
          ],
  });

  if (process.env.NODE_ENV === 'development') {
    // 开发期把慢查询打出来，便于发现 N+1 与缺失索引
    client.$on('query', (e) => {
      if (e.duration > 200) {
        console.warn(`[prisma] slow query ${e.duration}ms: ${e.query.slice(0, 300)}`);
      }
    });
  }

  return client;
}

// 热重载（tsx watch / Next dev）下复用连接，避免连接池被打爆
export const prisma: PrismaClient = globalThis.__orbit_prisma ?? createClient();

if (process.env.NODE_ENV !== 'production') {
  globalThis.__orbit_prisma = prisma;
}

export type {
  Agent,
  AgentVersion,
  AuditLog,
  Conversation,
  Document,
  DocumentChunk,
  Invoice,
  KnowledgeBase,
  Membership,
  Message,
  ModelPrice,
  ModelRoute,
  Plan,
  Project,
  Prompt,
  PromptVersion,
  ProviderCredential,
  Run,
  RunStep,
  Subscription,
  Tenant,
  Tool,
  UsageEvent,
  User,
} from '@prisma/client';
export {
  AgentStatus,
  ApiKeyStatus,
  CreditEntryType,
  DocumentSourceType,
  DocumentStatus,
  InvoiceStatus,
  MembershipRole,
  MembershipStatus,
  MessageRole,
  PlanTier,
  Prisma,
  ProjectStatus,
  PromptStatus,
  ProviderKind,
  RunStatus,
  StepKind,
  StepStatus,
  SubscriptionStatus,
  TenantStatus,
  ToolKind,
  UsageKind,
  WebhookDeliveryStatus,
} from '@prisma/client';
export {
  type BillingInput,
  billingPeriod,
  buildInvoiceNumber,
  calculateInvoice,
  DEFAULT_MARKUP,
  type InvoiceCalculation,
  type LineItem,
  previousMonth,
  round2,
  round6,
} from './billing-calc.js';
export {
  type GenerateInvoiceParams,
  type GenerateInvoiceResult,
  generateInvoice,
  lastMonthStart,
  listBillableTenants,
  type TenantBillingRow,
} from './billing-invoice.js';
export {
  purgeByRetention,
  type RetentionPurgeResult,
} from './retention.js';
export {
  downgradeExpiredTrials,
  type TrialExpiryResult,
} from './subscription-lifecycle.js';
export { currentTenantId, type TenantTx, withBypass, withTenant } from './tenant-context.js';
export {
  __clearPriceCache,
  computeUnitCost,
  lookupPrice,
  type ModelPricing,
  type RecordUsageParams,
  recordUsage,
  recordUsageEvent,
  roundTo,
  type UsageCost,
} from './usage-pricing.js';
export {
  type BroadcastResult,
  broadcastEvent,
  /** 空容器：本次没有广播事件但仍需返回同类型时用 */
  EMPTY_PENDING_DELIVERIES,
  hasSubscribers,
  /** 只能消费、不能读 id 的待入队容器（见 webhook-broadcast.ts 的说明） */
  type PendingDeliveryIds,
  signPayload,
  verifySignature,
  type WebhookEnvelope,
} from './webhook-broadcast.js';
export {
  WEBHOOK_EVENT_DESCRIPTIONS,
  WEBHOOK_EVENT_NAMES,
  type WebhookEventName,
} from './webhook-events.js';
