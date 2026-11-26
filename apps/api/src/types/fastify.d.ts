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
    };
    /** tenant 中间件解析并校验过的租户 id */
    tenantId?: string;
    /** tenant 中间件校验后的 membership 角色（以 DB 为准） */
    tenantRole?: MembershipRoleName;
  }
}
