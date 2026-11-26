import { z } from 'zod';

/**
 * 成员角色。
 *
 * 这里用字面量元组而不是从 Prisma 枚举反向推导，是为了让 zod schema 与运行时常量
 * 都拿到可用的 tuple（z.enum 需要 readonly string[]）。取值必须与
 * schema.prisma 的 `enum MembershipRole` 保持一致。
 */
export const MEMBERSHIP_ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'] as const;
export type MembershipRoleName = (typeof MEMBERSHIP_ROLES)[number];

export const membershipRoleSchema = z.enum(MEMBERSHIP_ROLES);

/** 角色强弱：数字越大权限越高。用于「至少 XX 角色」的判断 */
const ROLE_RANK: Record<MembershipRoleName, number> = {
  VIEWER: 10,
  MEMBER: 20,
  ADMIN: 30,
  OWNER: 40,
};

export function roleRank(role: MembershipRoleName): number {
  return ROLE_RANK[role];
}

/** 当前角色是否命中允许列表 */
export function hasRole(
  actual: MembershipRoleName,
  allowed: readonly MembershipRoleName[],
): boolean {
  return allowed.includes(actual);
}

/** 写操作最低角色：VIEWER 只读，其余可写 */
export const WRITE_ROLES: readonly MembershipRoleName[] = ['OWNER', 'ADMIN', 'MEMBER'];

/** 管理类操作（改租户设置、管成员）*/
export const ADMIN_ROLES: readonly MembershipRoleName[] = ['OWNER', 'ADMIN'];
