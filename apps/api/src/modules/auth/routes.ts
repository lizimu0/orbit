import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AUDIT_ACTIONS, recordAudit } from '../../lib/audit.js';
import {
  clearAuthCookies,
  readRefreshToken,
  setAuthCookies,
  setTenantCookie,
} from '../../lib/cookies.js';
import { UnauthorizedError } from '../../lib/errors.js';
import { authenticate } from '../../middleware/auth.js';
import { loadTenantMembership } from '../../middleware/tenant.js';
import {
  loginInputSchema,
  logoutInputSchema,
  meResponseSchema,
  refreshInputSchema,
  registerInputSchema,
  sessionResponseSchema,
} from './schemas.js';
import * as authService from './service.js';

/**
 * 认证路由。
 *
 * 令牌下发策略：
 * - accessToken 同时出现在响应体（给 SDK / CLI 用）和 httpOnly cookie（给浏览器用）；
 * - refreshToken **只**进 httpOnly cookie（浏览器）或响应体（非浏览器客户端显式请求时）。
 *   默认不把 refresh 放进 JSON，减少 XSS 能偷到的东西。
 */
export const authRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  function meta(request: { ip: string; headers: Record<string, unknown> }) {
    const ua = request.headers['user-agent'];
    return {
      ip: request.ip,
      ...(typeof ua === 'string' ? { userAgent: ua } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // 注册
  // -------------------------------------------------------------------------
  router.post(
    '/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: '注册并创建首个工作区',
        description: '成功后自动登录：accessToken 进 body，refreshToken 进 httpOnly cookie。',
        body: registerInputSchema,
        response: { 201: sessionResponseSchema },
      },
      config: {
        // 注册接口单独收紧限流，防批量注册
        rateLimit: { max: 10, timeWindow: '10 minutes' },
      },
    },
    async (request, reply) => {
      const result = await authService.register(request.body, meta(request));

      setAuthCookies(reply, {
        accessToken: result.tokens.accessToken,
        refreshToken: result.tokens.refreshToken,
        accessExpiresIn: result.tokens.accessExpiresIn,
        refreshExpiresIn: result.tokens.refreshExpiresIn,
      });
      if (result.tenant) setTenantCookie(reply, result.tenant.id);

      return reply.status(201).send({
        accessToken: result.accessToken,
        expiresIn: result.expiresIn,
        user: result.user,
        tenant: result.tenant,
      });
    },
  );

  // -------------------------------------------------------------------------
  // 登录
  // -------------------------------------------------------------------------
  router.post(
    '/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: '登录',
        body: loginInputSchema,
        response: { 200: sessionResponseSchema },
      },
      config: {
        rateLimit: { max: 10, timeWindow: '5 minutes' },
      },
    },
    async (request, reply) => {
      const result = await authService.login(request.body, meta(request));

      // 审计登录成功。登录失败由 service 内部记录（见 recordLoginFailureAudit 的说明）。
      if (result.tenant) {
        await recordAudit({
          tenantId: result.tenant.id,
          actorType: 'user',
          actorUserId: result.user.id,
          action: AUDIT_ACTIONS.AUTH_LOGIN_SUCCEEDED,
          resourceType: 'session',
          ip: request.ip,
          userAgent: request.headers['user-agent'] ?? null,
        });
      }

      setAuthCookies(reply, {
        accessToken: result.tokens.accessToken,
        refreshToken: result.tokens.refreshToken,
        accessExpiresIn: result.tokens.accessExpiresIn,
        refreshExpiresIn: result.tokens.refreshExpiresIn,
      });
      if (result.tenant) setTenantCookie(reply, result.tenant.id);

      return reply.status(200).send({
        accessToken: result.accessToken,
        expiresIn: result.expiresIn,
        user: result.user,
        tenant: result.tenant,
      });
    },
  );

  // -------------------------------------------------------------------------
  // 刷新（轮换）
  // -------------------------------------------------------------------------
  router.post(
    '/auth/refresh',
    {
      schema: {
        tags: ['auth'],
        summary: '刷新令牌（轮换）',
        description:
          '每次刷新都会作废旧 refresh token 并签发新的一对。检测到旧 token 复用时会撤销整个令牌家族。',
        body: refreshInputSchema,
        response: { 200: sessionResponseSchema },
      },
      config: {
        rateLimit: { max: 60, timeWindow: '5 minutes' },
      },
    },
    async (request, reply) => {
      const token = readRefreshToken(request, request.body.refreshToken);
      if (!token) {
        throw new UnauthorizedError('缺少刷新令牌', { reason: 'missing_refresh_token' });
      }

      const { tokens, claims } = await authService.refresh(token, meta(request));

      setAuthCookies(reply, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessExpiresIn: tokens.accessExpiresIn,
        refreshExpiresIn: tokens.refreshExpiresIn,
      });

      // 角色以 DB 为准重新查一次，供前端刷新本地菜单状态
      const membership = claims.tenantId
        ? await loadTenantMembership(claims.tenantId, claims.userId)
        : null;
      if (membership) setTenantCookie(reply, membership.tenantId);

      const user = await authService.me(claims.userId, claims.tenantId);

      return reply.status(200).send({
        accessToken: tokens.accessToken,
        expiresIn: tokens.accessExpiresIn,
        user: { id: user.user.id, email: user.user.email, name: user.user.name },
        tenant: membership
          ? {
              id: membership.tenantId,
              slug: membership.slug,
              name: membership.name,
              role: membership.role,
            }
          : null,
      });
    },
  );

  // -------------------------------------------------------------------------
  // 登出
  // -------------------------------------------------------------------------
  router.post(
    '/auth/logout',
    {
      preHandler: authenticate,
      schema: {
        tags: ['auth'],
        summary: '登出',
        description: '撤销当前会话；allDevices=true 时撤销该用户全部会话。',
        body: logoutInputSchema,
        // 204 无响应体。这里必须用 zod 表示空响应：
        // 直接写 JSON Schema 字面量 `{ type: 'null' }` 会让 jsonSchemaTransform 抛
        // FST_ERR_INVALID_SCHEMA（它只接受 ZodType），进而整个 /openapi.json 生成失败。
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const userId = request.auth?.userId;
      if (!userId) throw new UnauthorizedError('未认证');

      const refreshToken = readRefreshToken(request, request.body.refreshToken) ?? undefined;

      await authService.logout({
        userId,
        ...(request.auth?.sessionId ? { sessionId: request.auth.sessionId } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        allDevices: request.body.allDevices,
      });

      clearAuthCookies(reply);
      // 响应 schema 是 z.null()，Fastify 的 zod serializer 要求显式传 null
      // （直接 send() 无参会触发「Expected 1 arguments, but got 0」）。
      return reply.status(204).send(null);
    },
  );

  // -------------------------------------------------------------------------
  // 当前用户
  // -------------------------------------------------------------------------
  router.get(
    '/auth/me',
    {
      preHandler: authenticate,
      schema: {
        tags: ['auth'],
        summary: '当前用户与其所属租户',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: { 200: meResponseSchema },
      },
    },
    async (request) => {
      const userId = request.auth?.userId;
      if (!userId) throw new UnauthorizedError('未认证');

      const result = await authService.me(userId, request.auth?.tenantId);
      return result;
    },
  );
};
