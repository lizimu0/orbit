import { request } from './api-client';

/**
 * 平台管理端 API。
 *
 * 与租户内 API 的区别：
 *   - 所有接口要求 `isPlatformAdmin`
 *   - 跨租户读取（后端走 withBypass，绕过 RLS）
 *   - 不能用 API Key 调用
 */

export type PlanTier = 'FREE' | 'PRO' | 'TEAM' | 'ENTERPRISE';
export type TenantStatus = 'ACTIVE' | 'SUSPENDED' | 'DELETED';

// ---------------------------------------------------------------------------
// 租户
// ---------------------------------------------------------------------------

export interface AdminTenantSummary {
  id: string;
  slug: string;
  name: string;
  status: TenantStatus;
  planTier: PlanTier;
  memberCount: number;
  projectCount: number;
  monthTokens: number;
  monthCostUsd: number;
  createdAt: string;
  suspendedAt: string | null;
  trialEndsAt: string | null;
}

export async function listTenants(params?: {
  status?: TenantStatus;
  planTier?: PlanTier;
  q?: string;
  limit?: number;
  cursor?: string;
}): Promise<{
  items: AdminTenantSummary[];
  nextCursor: string | null;
  total: number;
  summary: { total: number; active: number; suspended: number };
}> {
  return request('/admin/tenants', {
    query: {
      ...(params?.status ? { status: params.status } : {}),
      ...(params?.planTier ? { planTier: params.planTier } : {}),
      ...(params?.q ? { q: params.q } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      ...(params?.cursor ? { cursor: params.cursor } : {}),
    },
  });
}

export interface AdminTenantDetail {
  id: string;
  slug: string;
  name: string;
  status: TenantStatus;
  planTier: PlanTier;
  settings: unknown;
  trialEndsAt: string | null;
  suspendedAt: string | null;
  createdAt: string;
  updatedAt: string;
  subscription: {
    status: string;
    planTier: string;
    seats: number;
    currentPeriodStart: string;
    currentPeriodEnd: string;
    overrides: unknown;
  } | null;
  members: Array<{
    userId: string;
    email: string;
    name: string | null;
    role: string;
    status: string;
    joinedAt: string;
    lastLoginAt: string | null;
  }>;
  projects: Array<{ id: string; name: string; slug: string; status: string; createdAt: string }>;
  usageSeries: Array<{ day: string; tokens: number; costUsd: number }>;
  invoices: Array<{
    id: string;
    number: string;
    status: string;
    totalUsd: number;
    periodStart: string;
    periodEnd: string;
    dueAt: string | null;
    paidAt: string | null;
  }>;
}

export async function getTenant(tenantId: string): Promise<AdminTenantDetail> {
  return request(`/admin/tenants/${encodeURIComponent(tenantId)}`);
}

export async function setTenantStatus(
  tenantId: string,
  status: 'ACTIVE' | 'SUSPENDED',
  reason?: string,
): Promise<{ id: string; status: string; suspendedAt: string | null }> {
  return request(`/admin/tenants/${encodeURIComponent(tenantId)}/status`, {
    method: 'PATCH',
    body: { status, ...(reason ? { reason } : {}) },
  });
}

// ---------------------------------------------------------------------------
// 用户
// ---------------------------------------------------------------------------

export interface AdminUserSummary {
  id: string;
  email: string;
  name: string | null;
  isPlatformAdmin: boolean;
  tenantCount: number;
  lastLoginAt: string | null;
  createdAt: string;
}

export async function listUsers(params?: {
  q?: string;
  platformAdminsOnly?: boolean;
  limit?: number;
  cursor?: string;
}): Promise<{ items: AdminUserSummary[]; nextCursor: string | null; total: number }> {
  return request('/admin/users', {
    query: {
      ...(params?.q ? { q: params.q } : {}),
      ...(params?.platformAdminsOnly ? { platformAdminsOnly: params.platformAdminsOnly } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      ...(params?.cursor ? { cursor: params.cursor } : {}),
    },
  });
}

export async function setPlatformAdmin(
  userId: string,
  isPlatformAdmin: boolean,
): Promise<{ id: string; isPlatformAdmin: boolean }> {
  return request(`/admin/users/${encodeURIComponent(userId)}/platform-admin`, {
    method: 'PATCH',
    body: { isPlatformAdmin },
  });
}

// ---------------------------------------------------------------------------
// 套餐
// ---------------------------------------------------------------------------

export interface AdminPlan {
  tier: PlanTier;
  name: string;
  limits: unknown;
  monthlyUsd: number | null;
  isPublic: boolean;
  tenantCount: number;
}

export async function listPlans(): Promise<AdminPlan[]> {
  const result = await request<{ items: AdminPlan[] }>('/admin/plans');
  return result.items;
}

export async function updatePlan(
  tier: PlanTier,
  patch: {
    name?: string;
    limits?: Record<string, unknown>;
    monthlyUsd?: number | null;
    isPublic?: boolean;
  },
): Promise<AdminPlan> {
  return request(`/admin/plans/${encodeURIComponent(tier)}`, { method: 'PATCH', body: patch });
}

// ---------------------------------------------------------------------------
// 平台统计
// ---------------------------------------------------------------------------

export interface PlatformStats {
  tenants: { total: number; active: number; suspended: number; newInPeriod: number };
  users: { total: number; platformAdmins: number };
  revenue: { paidUsd: number; outstandingUsd: number };
  cost: { modelCostUsd: number; grossMarginUsd: number; grossMarginPercent: number };
  usage: { tokens: number; runs: number };
  series: Array<{ day: string; tokens: number; costUsd: number }>;
  topTenantsByCost: Array<{ tenantId: string; name: string; costUsd: number }>;
}

export async function getPlatformStats(days = 30): Promise<PlatformStats> {
  return request('/admin/stats', { query: { days } });
}

// ---------------------------------------------------------------------------
// 跨租户审计
// ---------------------------------------------------------------------------

export interface AdminAuditEntry {
  id: string;
  tenantId: string;
  tenantName: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  actorType: string;
  actorUserId: string | null;
  actorEmail: string | null;
  ip: string | null;
  createdAt: string;
}

export async function listAdminAudit(params?: {
  tenantId?: string;
  action?: string;
  platformOnly?: boolean;
  limit?: number;
  cursor?: string;
}): Promise<{ items: AdminAuditEntry[]; nextCursor: string | null; total: number }> {
  return request('/admin/audit-logs', {
    query: {
      ...(params?.tenantId ? { tenantId: params.tenantId } : {}),
      ...(params?.action ? { action: params.action } : {}),
      ...(params?.platformOnly ? { platformOnly: params.platformOnly } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      ...(params?.cursor ? { cursor: params.cursor } : {}),
    },
  });
}

// ---------------------------------------------------------------------------
// 展示用元数据
// ---------------------------------------------------------------------------

export const PLAN_LABELS: Record<PlanTier, string> = {
  FREE: '免费版',
  PRO: '专业版',
  TEAM: '团队版',
  ENTERPRISE: '企业版',
};

export const TENANT_STATUS_LABELS: Record<TenantStatus, string> = {
  ACTIVE: '正常',
  SUSPENDED: '已停用',
  DELETED: '已删除',
};
