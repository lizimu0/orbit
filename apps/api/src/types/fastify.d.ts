import type { MembershipRoleName } from '../lib/roles.js';

/**
 * Fastify 类型增强。
 *
 * 只做「挂载点」声明，具体赋值在 plugins/request-context.ts 与 middleware/*。
 */
declare module 'fastify' {
  interface FastifyRequest {
    /** 请求 id：由 request-context 插件生成或沿用上游的 x-request-id */
    requestId: string;
    /** auth 中间件解析出的身份；未认证的公开路由上为 undefined */
    auth?: {
      userId: string;
      tenantId?: string;
      role?: MembershipRoleName;
      sessionId?: string;
      apiKeyId?: string;
    };
    /** tenant 中间件解析并校验过的租户 id */
    tenantId?: string;
    /** tenant 中间器校验后的 membership 角色（以 DB 为准） */
    tenantRole?: MembershipRoleName;
    /** 通过 API Key 认证时的权限范围；JWT 请求为 undefined（不受 scope 限制） */
    apiKeyScopes?: string[];
    /** API Key 绑定的项目，租户级密钥或用户会话则没有绑定。 */
    apiKeyProjectId?: string;
  }
}
