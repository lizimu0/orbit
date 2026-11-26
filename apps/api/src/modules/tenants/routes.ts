import { createTenantInputSchema, tenantSummarySchema } from '@orbit/contracts';
import { prisma, withBypass } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../lib/env.js';
import { ConflictError } from '../../lib/errors.js';
import { slugify, withRandomSuffix } from '../../lib/slug.js';
import { authenticate } from '../../middleware/auth.js';
import {
  loadTenantMembership,
  requireTenantId,
  resolveTenant,
  TenantRequiredError,
} from '../../middleware/tenant.js';
import { isUniqueViolation } from '../auth/service.js';

/**
 * 租户路由。
 *
 * 注意：`GET /tenants/current` 必须注册在 `GET /tenants/:id` 之前（Fastify 静态路由优先，
 * 但我们干脆不提供 `:id` 版本 —— 避免和 `current` 冲突，也减少枚举面）。
 */

const listTenantsResponseSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      planTier: z.enum(['FREE', 'PRO', 'TEAM', 'ENTERPRISE']),
      role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
      createdAt: z.string().datetime().optional(),
    }),
  ),
});

const currentTenantResponseSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  planTier: z.string(),
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
});

export const tenantRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  router.get(
    '/tenants',
    {
      preHandler: authenticate,
      schema: {
        tags: ['tenants'],
        summary: '我加入的工作区',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: { 200: listTenantsResponseSchema },
      },
    },
    async (request) => {
      const userId = request.auth?.userId;
      if (!userId) throw new TenantRequiredError('未认证');

      // 直接复用 authService 的查询，保证「切换器列表」与「/auth/me」口径一致
      const { me } = await import('../auth/service.js');
      const result = await me(userId);
      return {
        items: result.tenants.map((t) => ({
          id: t.id,
          slug: t.slug,
          name: t.name,
          planTier: t.planTier as 'FREE' | 'PRO' | 'TEAM' | 'ENTERPRISE',
          role: t.role,
        })),
      };
    },
  );

  router.post(
    '/tenants',
    {
      preHandler: authenticate,
      schema: {
        tags: ['tenants'],
        summary: '创建工作区',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: createTenantInputSchema,
        response: { 201: tenantSummarySchema },
      },
      config: {
        rateLimit: { max: 5, timeWindow: '1 hour' },
      },
    },
    async (request, reply) => {
      const userId = request.auth?.userId;
      if (!userId) throw new TenantRequiredError('未认证');

      const base = request.body.slug ?? slugify(request.body.name, 'workspace');
      let slug = base;

      // tenant.slug 是全局唯一：先探测，冲突就换随机后缀。
      // 仍可能与并发请求撞车，所以外面还要 catch P2002。
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const taken = await prisma.tenant.findUnique({ where: { slug }, select: { id: true } });
        if (!taken) break;
        slug = withRandomSuffix(base);
      }

      const now = new Date();
      const periodEnd = new Date(now);
      periodEnd.setMonth(periodEnd.getMonth() + 1);

      try {
        const tenant = await withBypass(
          async (tx) => {
            const created = await tx.tenant.create({
              data: {
                slug,
                name: request.body.name,
                planTier: 'FREE',
                settings: { locale: 'zh-CN', timezone: 'Asia/Shanghai' },
              },
              select: { id: true, slug: true, name: true, planTier: true },
            });

            await tx.membership.create({
              data: { tenantId: created.id, userId, role: 'OWNER', status: 'ACTIVE' },
            });

            await tx.subscription.create({
              data: {
                tenantId: created.id,
                planTier: 'FREE',
                status: 'TRIALING',
                currentPeriodStart: now,
                currentPeriodEnd: periodEnd,
                seats: 1,
                provider: env.BILLING_MODE,
              },
            });

            return created;
          },
          { timeoutMs: 20_000 },
        );

        return reply.status(201).send({
          id: tenant.id,
          slug: tenant.slug,
          name: tenant.name,
          planTier: tenant.planTier as 'FREE' | 'PRO' | 'TEAM' | 'ENTERPRISE',
          role: 'OWNER' as const,
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictError('该工作区标识已被占用，请换一个', { slug });
        }
        throw error;
      }
    },
  );

  router.get(
    '/tenants/current',
    {
      preHandler: [authenticate, resolveTenant],
      schema: {
        tags: ['tenants'],
        summary: '当前请求上下文所在的工作区',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: { 200: currentTenantResponseSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      // 复用 middleware 里的查询：它已经在一个 withTenant() 事务内，RLS 才能放行
      const membership = await loadTenantMembership(tenantId, request.auth?.userId ?? '');
      if (!membership) throw new TenantRequiredError('租户不存在或无权限');

      return {
        id: membership.tenantId,
        slug: membership.slug,
        name: membership.name,
        planTier: membership.planTier,
        role: membership.role,
      };
    },
  );
};
