import { COOKIE_NAMES, HEADERS } from '@orbit/config';
import { withTenant } from '@orbit/db';
import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { setContextTenant } from '../lib/context.js';
import { AppError, ForbiddenError } from '../lib/errors.js';
import { hasRole, type MembershipRoleName, WRITE_ROLES } from '../lib/roles.js';
import { isApiKeyRequest } from './auth.js';

/**
 * 租户解析与授权。
 *
 * 顺序：`X-Tenant-Id` 头 > JWT 的 `tid` > `orbit_tid` cookie。
 * 解析出候选租户后，**必须**回数据库校验 membership：
 *   - 用户可能已被移出该租户（token 还没过期）；
 *   - 角色可能已被降级（不能继续信任 JWT 里的 role 快照）；
 *   - 租户可能被停用。
 *
 * 校验走 `withTenant()`：memberships / tenants 都受 RLS 约束，
 * 裸 `prisma.membership.findMany()` 会被 RLS 拦掉（这是设计意图，不要绕）。
 */

/** 租户上下文缺失时用这个 code，前端可据此触发「选择租户」流程 */
export class TenantRequiredError extends AppError {
  constructor(message = '缺少租户上下文，请指定 X-Tenant-Id 或先选择租户') {
    super('TENANT_REQUIRED', message, 400);
  }
}

function candidateTenantId(request: FastifyRequest): string | null {
  const header = request.headers[HEADERS.TENANT_ID];
  if (typeof header === 'string' && header.trim().length > 0) {
    return header.trim();
  }
  const fromToken = request.auth?.tenantId;
  if (fromToken && fromToken.length > 0) return fromToken;
  const fromCookie = request.cookies[COOKIE_NAMES.TENANT];
  if (fromCookie && fromCookie.length > 0) return fromCookie;
  return null;
}

export interface TenantMembership {
  tenantId: string;
  role: MembershipRoleName;
  slug: string;
  name: string;
  planTier: string;
}

/**
 * 校验 (tenantId, userId) 的 membership 并返回租户视图。
 * 单独导出，供 auth/me、tenants 路由复用，避免重复写查询。
 */
export async function loadTenantMembership(
  tenantId: string,
  userId: string,
): Promise<TenantMembership | null> {
  return withTenant(tenantId, async (tx) => {
    const membership = await tx.membership.findUnique({
      where: { tenantId_userId: { tenantId, userId } },
      select: { role: true, status: true },
    });
    if (membership?.status !== 'ACTIVE') return null;

    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { slug: true, name: true, planTier: true, status: true },
    });
    if (tenant?.status !== 'ACTIVE') return null;

    return {
      tenantId,
      role: membership.role as MembershipRoleName,
      slug: tenant.slug,
      name: tenant.name,
      planTier: tenant.planTier,
    };
  });
}

/**
 * preHandler：解析并校验租户，挂 `request.tenantId` / `request.tenantRole`。
 * 前置条件：先挂 `authenticate`（需要 request.auth.userId）。
 */
export const resolveTenant: preHandlerHookHandler = async (request: FastifyRequest) => {
  if (isApiKeyRequest(request)) {
    throw new ForbiddenError('此操作需要用户会话', { reason: 'user_session_required' });
  }

  const userId = request.auth?.userId;
  if (!userId) {
    throw new ForbiddenError('未认证，无法解析租户上下文');
  }

  const tenantId = candidateTenantId(request);
  if (!tenantId) {
    throw new TenantRequiredError();
  }

  const membership = await loadTenantMembership(tenantId, userId);
  if (!membership) {
    // 统一 403：不区分「租户不存在」「你不是成员」「租户被停用」，避免枚举租户
    throw new ForbiddenError('无权访问该租户，或租户已停用', { tenantId });
  }

  request.tenantId = membership.tenantId;
  request.tenantRole = membership.role;
  setContextTenant(membership.tenantId, membership.role);
};

/**
 * 角色守卫工厂：`requireRole('OWNER', 'ADMIN')`。
 * 必须在 `resolveTenant` 之后使用。
 */
export function requireRole(...roles: MembershipRoleName[]): preHandlerHookHandler {
  return async (request: FastifyRequest) => {
    const role = request.tenantRole;
    if (!role) {
      throw new ForbiddenError('缺少租户角色上下文');
    }
    if (!hasRole(role, roles)) {
      throw new ForbiddenError('当前角色无权执行该操作', {
        requiredRoles: roles,
        actualRole: role,
      });
    }
  };
}

export const requireTenantWrite = requireRole(...WRITE_ROLES);

/**
 * handler 里取租户 id 的断言版本。
 * 类型上收窄成 string，省掉每处 `request.tenantId!`（noNonNullAssertion 也被 biome 警告）。
 */
export function requireTenantId(request: FastifyRequest): string {
  const tenantId = request.tenantId;
  if (!tenantId) {
    throw new TenantRequiredError();
  }
  return tenantId;
}
