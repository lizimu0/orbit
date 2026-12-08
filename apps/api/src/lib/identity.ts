import { withBypass } from '@orbit/db';
import type { MembershipRoleName } from './roles.js';

/**
 * 身份相关的跨租户读取。
 *
 * ⚠️ 这里**故意**用了 `withBypass()`，原因与边界都要说清楚：
 *
 * memberships / tenants 都启用了 FORCE RLS（见 prisma/sql/02_rls.sql），
 * 而「登录时决定进哪个租户」「/v1/auth/me 列出我加入的租户」这两个动作
 * 天然发生在**还没有租户上下文**的时候。没有上下文 → RLS 让所有行不可见 →
 * 不绕过就永远查不到自己的 membership，形成死锁。
 *
 * 控制措施：
 * 1. 调用点登记在 `BYPASS_ALLOWLIST`（见 docs/06）。请求路径上不只有这个文件；
 * 2. 查询条件**强制**带 `userId = 当前认证用户`，不提供任何「按 id 查任意租户」的入口；
 * 3. 只读（findMany / findUnique），不做写操作。
 *
 * TODO(M2): 更干净的做法是在 packages/db 里加一个 SECURITY DEFINER 函数
 *   `app.list_user_tenants(uid text)`，或者给 memberships 增加一条
 *   `USING (user_id = current_setting('app.current_user_id', true))` 的辅助策略，
 *   这样连 withBypass 都不需要。已同步给 db 负责人，落地后删掉本文件的 bypass 调用。
 */

export interface UserTenantSummary {
  tenantId: string;
  slug: string;
  name: string;
  planTier: string;
  role: MembershipRoleName;
  joinedAt: Date;
}

/** 列出用户加入的、且租户仍 ACTIVE 的全部租户（按加入时间升序） */
export async function listUserTenants(userId: string): Promise<UserTenantSummary[]> {
  const rows = await withBypass(async (tx) =>
    tx.membership.findMany({
      where: {
        userId,
        status: 'ACTIVE',
        tenant: { status: 'ACTIVE' },
      },
      select: {
        role: true,
        createdAt: true,
        tenant: { select: { id: true, slug: true, name: true, planTier: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
  );

  return rows.map((row) => ({
    tenantId: row.tenant.id,
    slug: row.tenant.slug,
    name: row.tenant.name,
    planTier: row.tenant.planTier,
    role: row.role as MembershipRoleName,
    joinedAt: row.createdAt,
  }));
}

/**
 * 选默认租户：优先 OWNER，其次 ADMIN，最后按加入时间取最早的。
 * 登录不带 tenantId 时用它决定 token 里的 `tid`。
 */
export function pickDefaultTenant(tenants: UserTenantSummary[]): UserTenantSummary | null {
  const rank: Record<string, number> = { OWNER: 0, ADMIN: 1, MEMBER: 2, VIEWER: 3 };
  const sorted = [...tenants].sort((a, b) => {
    const diff = (rank[a.role] ?? 9) - (rank[b.role] ?? 9);
    if (diff !== 0) return diff;
    return a.joinedAt.getTime() - b.joinedAt.getTime();
  });
  return sorted[0] ?? null;
}
