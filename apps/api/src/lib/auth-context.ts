import type { MembershipRoleName } from './roles.js';

/**
 * 请求级身份与租户上下文。
 *
 * 单独放一个纯类型模块，方便 middleware / 类型增强 / service 共用而不产生循环依赖。
 */

/** auth 中间件解析出的身份。tenantId / role 来自 JWT，可能在 resolveTenant 后被刷新 */
export interface AuthContext {
  userId: string;
  /** access token 里携带的租户（登录时选定的默认租户），可能为空 */
  tenantId?: string;
  /** 同上，JWT 里的角色快照；resolveTenant 会以数据库为准覆盖 */
  role?: MembershipRoleName;
  /** 当前 access token 关联的会话 id，用于 logout 精确撤销 */
  sessionId?: string;
}

/** resolveTenant 校验 membership 后得到的租户视图 */
export interface ResolvedTenant {
  id: string;
  slug: string;
  name: string;
  planTier: string;
  status: string;
  role: MembershipRoleName;
}
