import { emailSchema, passwordSchema } from '@orbit/contracts';
import { prisma, withBypass } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AUDIT_ACTIONS, recordAudit, recordLoginFailureAudit } from '../../lib/audit.js';
import {
  clearAuthCookies,
  clearTenantCookie,
  readRefreshToken,
  setAuthCookies,
  setTenantCookie,
} from '../../lib/cookies.js';
import { AppError, UnauthorizedError } from '../../lib/errors.js';
import { authenticate, requireUserId } from '../../middleware/auth.js';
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

      void authService.sendVerificationEmail(result.user.id, result.user.email);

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
      /**
       * ⚠️ 登录失败必须记审计（P1-5）。
       *
       * 早期注释写着"登录失败由 service 内部记录"，但
       * `recordLoginFailureAudit` **全仓没有任何调用点** ——
       * 暴力破解、撞库、凭据填充在审计里**完全看不到痕迹**。
       *
       * 这既影响事后追溯，也让"异常登录告警"失去数据来源。
       */
      let result: Awaited<ReturnType<typeof authService.login>>;
      try {
        result = await authService.login(request.body, meta(request));
      } catch (error) {
        /**
         * 失败审计要尽量落库。
         *
         * `recordLoginFailureAudit` 在**没有租户归属时会直接返回**
         *（audit_logs.tenant_id 是 NOT NULL + 外键）。
         * 而登录失败恰恰最常见于"邮箱不存在"—— 那种情况查不到租户。
         *
         * 所以这里先尽力找出该邮箱所属的租户（存在则记到该租户下），
         * 找不到就退回平台审计（platform_audit_logs 允许 target_tenant_id 为空）。
         * 两者都没有等于完全不记，那正是这个修复要消除的。
         */
        const reason = error instanceof AppError ? error.code : 'LOGIN_FAILED';
        const email = request.body.email;

        void (async () => {
          try {
            const user = await prisma.user.findUnique({
              where: { email },
              select: {
                id: true,
                memberships: { select: { tenantId: true }, take: 1 },
              },
            });
            const tenantId = user?.memberships[0]?.tenantId ?? null;

            if (tenantId) {
              await recordLoginFailureAudit({
                userId: user?.id ?? null,
                tenantId,
                email,
                ip: request.ip,
                userAgent: request.headers['user-agent'] ?? null,
              });
              return;
            }

            /**
             * ⚠️ **必须用 withBypass 写入（P2-5）。**
             *
             *   `platform_audit_logs` 的 INSERT 策略是：
             *
             *     WITH CHECK (current_setting('app.bypass_rls', true) = 'on')
             *
             *   也就是说**只有 bypass 上下文能插入**。早期这里是裸的
             *   `prisma.platformAuditLog.create(...)` —— 运行时角色是
             *   `orbit_app`（NOSUPERUSER NOBYPASSRLS），于是策略直接拒绝，
             *   抛出的异常被外层那个空 catch 吞掉。
             *
             *   生产环境后果：所有「登录失败且找不到归属租户」的审计
             *   **静默丢失**。攻击者用不存在的邮箱暴力破解时，
             *   平台侧一条记录都不会有 —— 恰好是最需要审计的那类请求。
             *
             *   本地开发看不到这个 bug：`DATABASE_URL` 是 owner（超级用户），
             *   RLS 对它不生效，写入总是成功。
             */
            await withBypass(async (tx) =>
              tx.platformAuditLog.create({
                data: {
                  actorUserId: user?.id ?? null,
                  actorEmail: email,
                  action: 'auth.login.failed',
                  resourceType: 'session',
                  resourceId: null,
                  after: { reason } as never,
                  ip: request.ip,
                  userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
                },
              }),
            );
          } catch {
            // 审计失败不应改变登录失败本身的响应
          }
        })();

        throw error;
      }

      // 审计登录成功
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
      const userId = requireUserId(request);

      /**
       * 容错空 body。
       *
       * 路由声明了 `body: logoutInputSchema`，Fastify 对这类 POST 强制校验：
       * 客户端不带 body 时 `request.body` 可能是 null/undefined，
       * 直接读 `request.body.refreshToken` 会在校验阶段就 422 失败。
       *
       * 前端已改为传 `{}`，这里再做一层容错 —— 让"退出登录"这种
       * 用户主动的、应该永远成功的操作，不因为请求体格式而失败。
       */
      const body = (request.body ?? {}) as {
        refreshToken?: string;
        allDevices?: boolean;
      };

      const refreshToken = readRefreshToken(request, body.refreshToken) ?? undefined;

      await authService.logout({
        userId,
        ...(request.auth?.sessionId ? { sessionId: request.auth.sessionId } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        allDevices: body.allDevices ?? false,
      });

      clearAuthCookies(reply);
      /**
       * ⚠️ 必须同时清 `orbit_tid`。
       *
       * 那枚 cookie 的 maxAge 是 30 天（与 refresh token 同期），
       * 如果退出时不清：
       *   1. 它会残留一个月，泄露"这台机器属于哪个租户"
       *   2. 而它正是 middleware / session-reason 判断"曾有会话"的依据 ——
       *      残留会让下次访问被当成"access 过期"，走一遍无谓的续期尝试
       *
       * 早期 `clearTenantCookie` 全仓从未被调用过（定义了没用）。
       */
      clearTenantCookie(reply);
      // 响应 schema 是 z.null()，Fastify 的 zod serializer 要求显式传 null
      // （直接 send() 无参会触发「Expected 1 arguments, but got 0」）。
      return reply.status(204).send(null);
    },
  );

  router.post(
    '/auth/verify-email',
    {
      schema: {
        tags: ['auth'],
        summary: '验证邮箱',
        body: z.object({ token: z.string().min(1) }),
        response: { 200: z.object({ verified: z.literal(true) }) },
      },
    },
    async (request) => {
      await authService.verifyEmail(request.body.token);
      return { verified: true as const };
    },
  );

  router.post(
    '/auth/resend-verification',
    {
      preHandler: authenticate,
      schema: {
        tags: ['auth'],
        summary: '重发验证邮件',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: { 200: z.object({ sent: z.literal(true) }) },
      },
    },
    async (request) => {
      const userId = requireUserId(request);
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, emailVerifiedAt: true },
      });
      if (!user) throw new UnauthorizedError('用户不存在');
      if (!user.emailVerifiedAt) {
        await authService.sendVerificationEmail(user.id, user.email);
      }
      return { sent: true as const };
    },
  );

  router.post(
    '/auth/forgot-password',
    {
      schema: {
        tags: ['auth'],
        summary: '请求重置密码',
        description: '无论邮箱是否存在都返回成功，避免枚举账号。',
        body: z.object({ email: emailSchema }),
        response: { 200: z.object({ sent: z.literal(true) }) },
      },
      config: { rateLimit: { max: 5, timeWindow: '10 minutes' } },
    },
    async (request) => {
      await authService.requestPasswordReset(request.body.email);
      return { sent: true as const };
    },
  );

  router.post(
    '/auth/reset-password',
    {
      schema: {
        tags: ['auth'],
        summary: '用邮件链接设置新密码',
        body: z.object({ token: z.string().min(1), password: passwordSchema }),
        response: { 200: z.object({ reset: z.literal(true) }) },
      },
    },
    async (request) => {
      await authService.resetPassword(request.body.token, request.body.password);
      return { reset: true as const };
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
      const userId = requireUserId(request);

      const result = await authService.me(userId, request.auth?.tenantId);
      return result;
    },
  );
};
