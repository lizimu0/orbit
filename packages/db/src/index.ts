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

export { Prisma } from '@prisma/client';
export type {
  Tenant,
  User,
  Membership,
  Project,
  Agent,
  AgentVersion,
  KnowledgeBase,
  Document,
  DocumentChunk,
  Run,
  RunStep,
  Conversation,
  Message,
  UsageEvent,
  Plan,
  Subscription,
  Invoice,
  Prompt,
  PromptVersion,
  AuditLog,
  Tool,
  ModelRoute,
  ProviderCredential,
  ModelPrice,
} from '@prisma/client';

export {
  TenantStatus,
  MembershipRole,
  MembershipStatus,
  ProjectStatus,
  ApiKeyStatus,
  DocumentStatus,
  DocumentSourceType,
  AgentStatus,
  ToolKind,
  RunStatus,
  StepKind,
  StepStatus,
  MessageRole,
  UsageKind,
  PlanTier,
  SubscriptionStatus,
  InvoiceStatus,
  CreditEntryType,
  PromptStatus,
  WebhookDeliveryStatus,
  ProviderKind,
} from '@prisma/client';

export { withTenant, withBypass, currentTenantId, type TenantTx } from './tenant-context.js';
