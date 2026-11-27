/**
 * 后端契约对应的前端类型 + 容错解析。
 *
 * 说明：后端返回体可能带一层包装（{ items } / { data } / { project }），
 * 这里统一用 normalize* 收口，页面只面对稳定结构，避免后端微调导致白屏。
 */

export type PlanTier = 'FREE' | 'PRO' | 'TEAM' | 'ENTERPRISE';
export type TenantStatus = 'ACTIVE' | 'SUSPENDED' | 'DELETED';
export type ProjectStatus = 'ACTIVE' | 'ARCHIVED';
export type MembershipRole = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';

export interface ApiUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  locale: string;
  isPlatformAdmin: boolean;
  createdAt: string;
}

export interface ApiTenant {
  id: string;
  slug: string;
  name: string;
  planTier: PlanTier;
  status: TenantStatus;
  role?: MembershipRole;
  createdAt: string;
}

export interface ApiProject {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSession {
  user: ApiUser | null;
  /** 仅在内存里保存，鉴权以 httpOnly cookie 为准 */
  accessToken: string | null;
  tenant: ApiTenant | null;
}

export interface DashboardSession {
  user: ApiUser;
  tenants: ApiTenant[];
  activeTenantId: string | null;
}

export interface CreateProjectInput {
  name: string;
  description?: string;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string | null;
  status?: ProjectStatus;
}

// ---------------------------------------------------------------------------
// 运行时解析工具
// ---------------------------------------------------------------------------

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readFirstString(...values: unknown[]): string | null {
  for (const value of values) {
    const text = readString(value);
    if (text) return text;
  }
  return null;
}

function toPlanTier(value: unknown): PlanTier {
  return value === 'PRO' || value === 'TEAM' || value === 'ENTERPRISE' ? value : 'FREE';
}

function toTenantStatus(value: unknown): TenantStatus {
  return value === 'SUSPENDED' || value === 'DELETED' ? value : 'ACTIVE';
}

function toProjectStatus(value: unknown): ProjectStatus {
  return value === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE';
}

function toRole(value: unknown): MembershipRole | undefined {
  return value === 'OWNER' || value === 'ADMIN' || value === 'MEMBER' || value === 'VIEWER'
    ? value
    : undefined;
}

export function normalizeUser(value: unknown): ApiUser | null {
  if (!isRecord(value)) return null;
  const id = readString(value.id);
  const email = readString(value.email);
  if (!id || !email) return null;
  return {
    id,
    email,
    name: readNullableString(value.name),
    avatarUrl: readNullableString(value.avatarUrl ?? value.avatar_url),
    locale: readString(value.locale) ?? 'zh-CN',
    isPlatformAdmin: value.isPlatformAdmin === true || value.is_platform_admin === true,
    createdAt: readFirstString(value.createdAt, value.created_at) ?? '',
  };
}

export function normalizeTenant(value: unknown): ApiTenant | null {
  if (!isRecord(value)) return null;
  const id = readString(value.id);
  if (!id) return null;
  const name = readFirstString(value.name, value.slug);
  if (!name) return null;
  return {
    id,
    slug: readFirstString(value.slug, value.name) ?? id,
    name,
    planTier: toPlanTier(value.planTier ?? value.plan_tier),
    status: toTenantStatus(value.status),
    role: toRole(value.role),
    createdAt: readFirstString(value.createdAt, value.created_at) ?? '',
  };
}

export function normalizeProject(value: unknown): ApiProject | null {
  if (!isRecord(value)) return null;
  const id = readString(value.id);
  const name = readString(value.name);
  if (!id || !name) return null;
  return {
    id,
    name,
    slug: readString(value.slug) ?? name,
    description: readNullableString(value.description),
    status: toProjectStatus(value.status),
    createdAt: readFirstString(value.createdAt, value.created_at) ?? '',
    updatedAt: readFirstString(value.updatedAt, value.updated_at) ?? '',
  };
}

/** 从可能的包装结构里取数组：数组本身、{ items }、{ data }、{ projects }… */
function extractList(value: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return [];
  for (const key of keys) {
    const candidate = value[key];
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

/** 从可能的包装结构里取单个对象：对象本身、{ data }、{ [key]: obj } */
function extractItem(value: unknown, keys: readonly string[]): unknown {
  if (!isRecord(value)) return value;
  for (const key of keys) {
    const candidate = value[key];
    if (isRecord(candidate)) return candidate;
  }
  return value;
}

export function normalizeProjectList(value: unknown): ApiProject[] {
  return extractList(value, ['items', 'data', 'projects', 'results'])
    .map(normalizeProject)
    .filter((item): item is ApiProject => item !== null);
}

export function normalizeProjectResponse(value: unknown): ApiProject | null {
  return normalizeProject(extractItem(value, ['project', 'data', 'item']));
}

export function normalizeTenantList(value: unknown): ApiTenant[] {
  return extractList(value, ['items', 'data', 'tenants', 'results'])
    .map(normalizeTenant)
    .filter((item): item is ApiTenant => item !== null);
}

export function normalizeTenantResponse(value: unknown): ApiTenant | null {
  return normalizeTenant(extractItem(value, ['tenant', 'data', 'item']));
}

/** GET /v1/auth/me 的身份、可用工作区和当前工作区。 */
export function normalizeMeResponse(value: unknown): DashboardSession | null {
  if (!isRecord(value)) return null;
  const payload = isRecord(value.data) ? value.data : value;
  const user = normalizeUser(payload.user ?? payload);
  if (!user) return null;
  return {
    user,
    tenants: normalizeTenantList(payload.tenants).filter((tenant) => tenant.status === 'ACTIVE'),
    activeTenantId: readString(payload.activeTenantId),
  };
}

export function normalizeAuthSession(value: unknown): AuthSession {
  const root = isRecord(value) ? value : {};
  const payload = isRecord(root.data) ? root.data : root;
  const userSource = payload.user ?? payload.me ?? payload;
  return {
    user: normalizeUser(userSource),
    accessToken: readFirstString(payload.accessToken, payload.access_token, payload.token),
    tenant: normalizeTenant(payload.tenant ?? payload.currentTenant ?? payload.current_tenant),
  };
}
