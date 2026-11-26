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
  const client = new PrismaClient({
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
  hasSubscribers,
  signPayload,
  verifySignature,
  type WebhookEnvelope,
} from './webhook-broadcast.js';
export {
  WEBHOOK_EVENT_DESCRIPTIONS,
  WEBHOOK_EVENT_NAMES,
  type WebhookEventName,
} from './webhook-events.js';
