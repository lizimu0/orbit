import { request } from './api-client';

/**
 * 用量与账单 API。
 */

export interface UsagePoint {
  day: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface UsageModelBreakdown {
  model: string;
  quantity: number;
  costUsd: number;
}

export interface UsageSummary {
  periodStart: string;
  periodEnd: string;
  tokensUsed: number;
  runsUsed: number;
  costUsd: number;
  quota: {
    llmTokensPerMonth: number;
    runsPerMonth: number;
    tokensPercent: number;
    runsPercent: number;
  };
  series: UsagePoint[];
  byModel: UsageModelBreakdown[];
}

export interface UsageEvent {
  id: string;
  kind: string;
  quantity: number;
  unitCostUsd: number;
  costUsd: number;
  provider: string | null;
  model: string | null;
  runId: string | null;
  occurredAt: string;
}

export async function getUsageSummary(params?: { days?: number }): Promise<UsageSummary> {
  return request<UsageSummary>('/usage', {
    query: { ...(params?.days !== undefined ? { days: params.days } : {}) },
  });
}

export async function listUsageEvents(params?: { limit?: number; cursor?: string }): Promise<{
  items: UsageEvent[];
  nextCursor: string | null;
}> {
  return request('/usage/events', {
    query: {
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      ...(params?.cursor ? { cursor: params.cursor } : {}),
    },
  });
}

// ---------------------------------------------------------------------------
// 账单
// ---------------------------------------------------------------------------

export interface InvoiceLineItem {
  kind: 'subscription' | 'model_usage' | 'overage' | 'discount' | 'adjustment';
  description: string;
  quantity?: number;
  unitPrice?: number;
  amountUsd: number;
  details?: Record<string, unknown>;
}

export interface Invoice {
  id: string;
  number: string;
  status: 'DRAFT' | 'OPEN' | 'PAID' | 'VOID' | 'UNCOLLECTIBLE';
  subtotalUsd: number;
  taxUsd: number;
  totalUsd: number;
  periodStart: string;
  periodEnd: string;
  lineItems: InvoiceLineItem[];
  dueAt: string | null;
  paidAt: string | null;
  createdAt: string;
}

export async function listInvoices(params?: {
  status?: Invoice['status'];
  limit?: number;
}): Promise<{
  items: Invoice[];
  nextCursor: string | null;
  total: number;
  outstandingUsd: number;
}> {
  return request('/billing/invoices', {
    query: {
      ...(params?.status ? { status: params.status } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
    },
  });
}

export async function getInvoice(invoiceId: string): Promise<Invoice> {
  return request(`/billing/invoices/${encodeURIComponent(invoiceId)}`);
}

/**
 * 手工生成账单。
 *
 * dryRun 时只算不写——用于「先看看这个月要收多少」。
 */
export async function generateInvoice(params?: {
  periodStart?: string;
  dryRun?: boolean;
}): Promise<
  | { created: true; invoice: Invoice }
  | { created: false; reason: string; preview?: { totalUsd: number; lineItems: InvoiceLineItem[] } }
> {
  const response = await request<
    | Invoice
    | {
        created: false;
        reason: string;
        preview?: { totalUsd: number; lineItems: InvoiceLineItem[] };
      }
  >('/billing/invoices', {
    method: 'POST',
    body: {
      ...(params?.periodStart ? { periodStart: params.periodStart } : {}),
      dryRun: params?.dryRun ?? false,
    },
  });

  // 201 返回 Invoice 本体（有 number 字段）；200 返回 { created: false, ... }
  if (typeof response === 'object' && response !== null && 'number' in response) {
    return { created: true, invoice: response as Invoice };
  }
  return response as {
    created: false;
    reason: string;
    preview?: { totalUsd: number; lineItems: InvoiceLineItem[] };
  };
}
