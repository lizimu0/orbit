import { prisma, withBypass } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { platformAdminGuards, requireAdminUserId } from '../../middleware/platform-admin.js';

/**
 * 平台管理端 API。
 *
 * ── 与租户内 API 的根本区别 ──
 *
 * 所有查询走 `withBypass()` —— 它会关闭 RLS，因此可以跨租户读取。
 * 这既是功能需要（运维要看到所有租户），也是**最大的风险点**：
 * 一旦这里的某个接口漏了鉴权，就等于全平台数据泄露。
 *
 * 所以每个路由都必须挂 `platformAdminGuards`，且所有写操作必须写审计。
 *
 * ── 审计的特殊性 ──
 *
 * 管理端操作**不属于任何租户**。但 audit_logs.tenant_id 是 NOT NULL 且
 * 有外键指向 tenants。所以跨租户操作（如「停用租户 X」）记到被操作的
 * 那个租户下；纯平台级操作（如「修改套餐价格」）记到……见下方各自的实现。
 */

// ---------------------------------------------------------------------------
// 通用 schema
// ---------------------------------------------------------------------------

const tenantStatusSchema = z.enum(['ACTIVE', 'SUSPENDED', 'DELETED']);
const planTierSchema = z.enum(['FREE', 'PRO', 'TEAM', 'ENTERPRISE']);

/** 取操作者邮箱（平台审计需要可读的操作者标识） */
async function loadActorEmail(adminId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: adminId },
    select: { email: true },
  });
  return user?.email ?? null;
}
export const adminRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // =========================================================================
  // 租户管理
  // =========================================================================

  // -------------------------------------------------------------------------
  // 租户列表
  // -------------------------------------------------------------------------
  router.get(
    '/admin/tenants',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '租户列表（跨租户）',
        description:
          '平台运维用。返回所有租户及其用量摘要。\n\n' +
          '**需要平台管理员权限**，且不能使用 API Key 调用。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          status: tenantStatusSchema.optional(),
          planTier: planTierSchema.optional(),
          /** 按名称或 slug 模糊搜索 */
          q: z.string().max(100).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                slug: z.string(),
                name: z.string(),
                status: z.string(),
                planTier: z.string(),
                memberCount: z.number().int(),
                projectCount: z.number().int(),
                monthTokens: z.number(),
                monthCostUsd: z.number(),
                createdAt: z.string().datetime(),
                suspendedAt: z.string().datetime().nullable(),
                trialEndsAt: z.string().datetime().nullable(),
              }),
            ),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
            /** 平台整体摘要（不受筛选影响） */
            summary: z.object({
              total: z.number().int(),
              active: z.number().int(),
              suspended: z.number().int(),
            }),
          }),
        },
      },
    },
    async (request) => {
      const { status, planTier, q, limit, cursor } = request.query;

      return withBypass(async (tx) => {
        const where = {
          ...(status ? { status } : {}),
          ...(planTier ? { planTier } : {}),
          ...(q
            ? {
                OR: [
                  { name: { contains: q, mode: 'insensitive' as const } },
                  { slug: { contains: q, mode: 'insensitive' as const } },
                ],
              }
            : {}),
        };

        const [total, rows, summary] = await Promise.all([
          tx.tenant.count({ where }),
          tx.tenant.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              slug: true,
              name: true,
              status: true,
              planTier: true,
              createdAt: true,
              suspendedAt: true,
              trialEndsAt: true,
              _count: { select: { memberships: true, projects: true } },
            },
          }),
          // 平台摘要：不受筛选影响，始终反映全局
          tx.tenant.groupBy({
            by: ['status'],
            _count: { _all: true },
          }),
        ]);

        // 本月用量：一次查询拿全部租户，避免 N+1
        const monthStart = new Date();
        monthStart.setUTCDate(1);
        monthStart.setUTCHours(0, 0, 0, 0);

        const usageByTenant = await tx.usageDaily.groupBy({
          by: ['tenantId'],
          where: { day: { gte: monthStart } },
          _sum: { quantity: true, costUsd: true },
        });
        const usageMap = new Map(
          usageByTenant.map((row) => [
            row.tenantId,
            {
              tokens: Number(row._sum.quantity ?? 0),
              cost: Number(row._sum.costUsd ?? 0),
            },
          ]),
        );

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => {
            const usage = usageMap.get(row.id);
            return {
              id: row.id,
              slug: row.slug,
              name: row.name,
              status: row.status,
              planTier: row.planTier,
              memberCount: row._count.memberships,
              projectCount: row._count.projects,
              monthTokens: usage?.tokens ?? 0,
              monthCostUsd: usage?.cost ?? 0,
              createdAt: row.createdAt.toISOString(),
              suspendedAt: row.suspendedAt?.toISOString() ?? null,
              trialEndsAt: row.trialEndsAt?.toISOString() ?? null,
            };
          }),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
          summary: {
            total: summary.reduce((sum, row) => sum + row._count._all, 0),
            active: summary.find((row) => row.status === 'ACTIVE')?._count._all ?? 0,
            suspended: summary.find((row) => row.status === 'SUSPENDED')?._count._all ?? 0,
          },
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 租户详情
  // -------------------------------------------------------------------------
  router.get(
    '/admin/tenants/:tenantId',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '租户详情',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ tenantId: z.string().min(1) }),
      },
    },
    async (request) => {
      const { tenantId } = request.params;

      return withBypass(async (tx) => {
        const tenant = await tx.tenant.findUnique({
          where: { id: tenantId },
          select: {
            id: true,
            slug: true,
            name: true,
            status: true,
            planTier: true,
            settings: true,
            trialEndsAt: true,
            suspendedAt: true,
            createdAt: true,
            updatedAt: true,
            subscription: true,
            memberships: {
              orderBy: { createdAt: 'asc' },
              select: {
                role: true,
                status: true,
                createdAt: true,
                user: { select: { id: true, email: true, name: true, lastLoginAt: true } },
              },
            },
            projects: {
              orderBy: { createdAt: 'desc' },
              take: 20,
              select: { id: true, name: true, slug: true, status: true, createdAt: true },
            },
          },
        });

        if (!tenant) throw new NotFoundError('租户不存在');

        // 近 30 天用量趋势
        const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
        const usage = await tx.usageDaily.groupBy({
          by: ['day'],
          where: { tenantId, day: { gte: since } },
          _sum: { quantity: true, costUsd: true },
          orderBy: { day: 'asc' },
        });

        // 账单
        const invoices = await tx.invoice.findMany({
          where: { tenantId },
          orderBy: { periodStart: 'desc' },
          take: 12,
          select: {
            id: true,
            number: true,
            status: true,
            totalUsd: true,
            periodStart: true,
            periodEnd: true,
            dueAt: true,
            paidAt: true,
          },
        });

        return {
          id: tenant.id,
          slug: tenant.slug,
          name: tenant.name,
          status: tenant.status,
          planTier: tenant.planTier,
          settings: tenant.settings,
          trialEndsAt: tenant.trialEndsAt?.toISOString() ?? null,
          suspendedAt: tenant.suspendedAt?.toISOString() ?? null,
          createdAt: tenant.createdAt.toISOString(),
          updatedAt: tenant.updatedAt.toISOString(),
          subscription: tenant.subscription
            ? {
                status: tenant.subscription.status,
                planTier: tenant.subscription.planTier,
                seats: tenant.subscription.seats,
                currentPeriodStart: tenant.subscription.currentPeriodStart.toISOString(),
                currentPeriodEnd: tenant.subscription.currentPeriodEnd.toISOString(),
                overrides: tenant.subscription.overrides,
              }
            : null,
          members: tenant.memberships.map((m) => ({
            userId: m.user.id,
            email: m.user.email,
            name: m.user.name,
            role: m.role,
            status: m.status,
            joinedAt: m.createdAt.toISOString(),
            lastLoginAt: m.user.lastLoginAt?.toISOString() ?? null,
          })),
          projects: tenant.projects.map((p) => ({
            id: p.id,
            name: p.name,
            slug: p.slug,
            status: p.status,
            createdAt: p.createdAt.toISOString(),
          })),
          usageSeries: usage.map((row) => ({
            day: row.day.toISOString().slice(0, 10),
            tokens: Number(row._sum.quantity ?? 0),
            costUsd: Number(row._sum.costUsd ?? 0),
          })),
          invoices: invoices.map((inv) => ({
            id: inv.id,
            number: inv.number,
            status: inv.status,
            totalUsd: Number(inv.totalUsd),
            periodStart: inv.periodStart.toISOString(),
            periodEnd: inv.periodEnd.toISOString(),
            dueAt: inv.dueAt?.toISOString() ?? null,
            paidAt: inv.paidAt?.toISOString() ?? null,
          })),
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 停用 / 恢复租户
  // -------------------------------------------------------------------------
  router.patch(
    '/admin/tenants/:tenantId/status',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '停用或恢复租户',
        description:
          '停用后该租户的所有 API 请求会被拒（鉴权层检查 status）。\n\n' +
          '**不删除数据** —— 停用是可逆的，删除由单独的接口负责。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ tenantId: z.string().min(1) }),
        body: z.object({
          status: z.enum(['ACTIVE', 'SUSPENDED']),
          /** 停用原因，记入审计；停用时应填写 */
          reason: z.string().max(500).optional(),
        }),
        response: {
          200: z.object({
            id: z.string(),
            status: z.string(),
            suspendedAt: z.string().datetime().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { tenantId } = request.params;
      const { status, reason } = request.body;
      const adminId = requireAdminUserId(request);

      return withBypass(async (tx) => {
        const before = await tx.tenant.findUnique({
          where: { id: tenantId },
          select: { status: true, name: true },
        });
        if (!before) throw new NotFoundError('租户不存在');

        if (before.status === status) {
          // 幂等：已经是目标状态，直接返回
          const current = await tx.tenant.findUnique({
            where: { id: tenantId },
            select: { id: true, status: true, suspendedAt: true },
          });
          return {
            id: current?.id ?? tenantId,
            status: current?.status ?? status,
            suspendedAt: current?.suspendedAt?.toISOString() ?? null,
          };
        }

        const updated = await tx.tenant.update({
          where: { id: tenantId },
          data: {
            status,
            suspendedAt: status === 'SUSPENDED' ? new Date() : null,
          },
          select: { id: true, status: true, suspendedAt: true },
        });

        // 停用/恢复**同时**写两处：
        //   1. 平台审计（跨租户运维记录，只有平台管理员能看）
        //   2. 租户审计（该租户的管理员有权知道"谁在什么时候停用了我们"）
        //
        // 这是有意的透明性：封禁决定不该是黑箱。
        // 但其他平台操作（授予管理员、改套餐）不写租户审计 —— 见各自实现。
        const actorEmail = await loadActorEmail(adminId);
        await tx.platformAuditLog.create({
          data: {
            actorUserId: adminId,
            actorEmail,
            action:
              status === 'SUSPENDED' ? 'platform.tenant.suspended' : 'platform.tenant.restored',
            resourceType: 'tenant',
            resourceId: tenantId,
            targetTenantId: tenantId,
            before: { status: before.status } as never,
            after: { status, ...(reason ? { reason } : {}) } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            actorUserId: adminId,
            action:
              status === 'SUSPENDED' ? 'platform.tenant.suspended' : 'platform.tenant.restored',
            resourceType: 'tenant',
            resourceId: tenantId,
            before: { status: before.status } as never,
            after: { status, ...(reason ? { reason } : {}) } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        return {
          id: updated.id,
          status: updated.status,
          suspendedAt: updated.suspendedAt?.toISOString() ?? null,
        };
      });
    },
  );

  // =========================================================================
  // 用户管理
  // =========================================================================

  router.get(
    '/admin/users',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '用户列表（跨租户）',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          q: z.string().max(100).optional(),
          /** 只看平台管理员 */
          platformAdminsOnly: z.coerce.boolean().default(false),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                email: z.string(),
                name: z.string().nullable(),
                isPlatformAdmin: z.boolean(),
                tenantCount: z.number().int(),
                lastLoginAt: z.string().datetime().nullable(),
                createdAt: z.string().datetime(),
              }),
            ),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      const { q, platformAdminsOnly, limit, cursor } = request.query;

      return withBypass(async (tx) => {
        const where = {
          ...(platformAdminsOnly ? { isPlatformAdmin: true } : {}),
          ...(q
            ? {
                OR: [
                  { email: { contains: q, mode: 'insensitive' as const } },
                  { name: { contains: q, mode: 'insensitive' as const } },
                ],
              }
            : {}),
        };

        const [total, rows] = await Promise.all([
          tx.user.count({ where }),
          tx.user.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              email: true,
              name: true,
              isPlatformAdmin: true,
              lastLoginAt: true,
              createdAt: true,
              _count: { select: { memberships: true } },
            },
          }),
        ]);

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => ({
            id: row.id,
            email: row.email,
            name: row.name,
            isPlatformAdmin: row.isPlatformAdmin,
            tenantCount: row._count.memberships,
            lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
            createdAt: row.createdAt.toISOString(),
          })),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 授予/撤销平台管理员
  //
  // 这是最高权限的授予操作，风险极高：
  //   - 不能撤销自己（否则可能把自己锁在外面）
  //   - 必须记审计
  // -------------------------------------------------------------------------
  router.patch(
    '/admin/users/:userId/platform-admin',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '授予或撤销平台管理员',
        description:
          '**不能修改自己**——防止误操作把自己锁在门外。\n\n' + '这类操作权限极高，全部记入审计。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ userId: z.string().min(1) }),
        body: z.object({ isPlatformAdmin: z.boolean() }),
        response: {
          200: z.object({ id: z.string(), isPlatformAdmin: z.boolean() }),
        },
      },
    },
    async (request) => {
      const { userId } = request.params;
      const { isPlatformAdmin } = request.body;
      const adminId = requireAdminUserId(request);

      if (userId === adminId) {
        throw new AppError(
          'CANNOT_MODIFY_SELF',
          '不能修改自己的平台管理员权限。如需撤销，请让另一位管理员操作。',
          400,
        );
      }

      return withBypass(async (tx) => {
        const before = await tx.user.findUnique({
          where: { id: userId },
          select: { isPlatformAdmin: true, email: true },
        });
        if (!before) throw new NotFoundError('用户不存在');

        const updated = await tx.user.update({
          where: { id: userId },
          data: { isPlatformAdmin },
          select: { id: true, isPlatformAdmin: true },
        });

        // 平台级操作，没有明确的租户归属。
        // 记到**操作者自己所属的第一个租户**下最合理 ——
        // 这样这条记录会出现在操作者所在租户的审计里，便于追溯。

        // ⚠️ 只写平台审计，**不写租户审计**。
        //
        // 早期实现记到「操作者自己所属的租户」下，后果是：
        // 该租户的管理员会在自己的审计页面看到
        // 「平台把某人的管理员权限授予了别人」—— 这是跨租户的运维行为，
        // 不该泄露给被运维的租户。
        const actorEmail = await loadActorEmail(adminId);
        await tx.platformAuditLog.create({
          data: {
            actorUserId: adminId,
            actorEmail,
            action: isPlatformAdmin ? 'platform.admin.granted' : 'platform.admin.revoked',
            resourceType: 'user',
            resourceId: userId,
            // 目标用户不属于某个特定租户，不设 targetTenantId
            before: { isPlatformAdmin: before.isPlatformAdmin } as never,
            after: { isPlatformAdmin, targetEmail: before.email } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        return { id: updated.id, isPlatformAdmin: updated.isPlatformAdmin };
      });
    },
  );

  // =========================================================================
  // 套餐与价格
  // =========================================================================

  router.get(
    '/admin/plans',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '套餐列表（含各档租户数）',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            items: z.array(
              z.object({
                tier: z.string(),
                name: z.string(),
                limits: z.unknown(),
                monthlyUsd: z.number().nullable(),
                isPublic: z.boolean(),
                tenantCount: z.number().int(),
              }),
            ),
          }),
        },
      },
    },
    async () => {
      return withBypass(async (tx) => {
        const [plans, counts] = await Promise.all([
          tx.plan.findMany({ orderBy: { monthlyUsd: 'asc' } }),
          tx.tenant.groupBy({ by: ['planTier'], _count: { _all: true } }),
        ]);

        const countMap = new Map(counts.map((row) => [row.planTier, row._count._all]));

        return {
          items: plans.map((plan) => ({
            tier: plan.tier,
            name: plan.name,
            limits: plan.limits,
            monthlyUsd: plan.monthlyUsd === null ? null : Number(plan.monthlyUsd),
            isPublic: plan.isPublic,
            tenantCount: countMap.get(plan.tier) ?? 0,
          })),
        };
      });
    },
  );

  router.patch(
    '/admin/plans/:tier',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '修改套餐',
        description: '只允许改 name / limits / monthlyUsd / isPublic。tier 本身不可改。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ tier: planTierSchema }),
        body: z.object({
          name: z.string().min(1).max(80).optional(),
          limits: z.record(z.unknown()).optional(),
          monthlyUsd: z.number().min(0).nullable().optional(),
          isPublic: z.boolean().optional(),
        }),
        response: {
          200: z.object({
            tier: z.string(),
            name: z.string(),
            limits: z.unknown(),
            monthlyUsd: z.number().nullable(),
            isPublic: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const { tier } = request.params;
      const body = request.body;
      const adminId = requireAdminUserId(request);

      return withBypass(async (tx) => {
        const before = await tx.plan.findUnique({ where: { tier } });
        if (!before) throw new NotFoundError('套餐不存在');

        const updated = await tx.plan.update({
          where: { tier },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.limits !== undefined ? { limits: body.limits as never } : {}),
            ...(body.monthlyUsd !== undefined ? { monthlyUsd: body.monthlyUsd } : {}),
            ...(body.isPublic !== undefined ? { isPublic: body.isPublic } : {}),
          },
        });

        // 套餐是全局配置，不属于任何租户 → 只写平台审计。
        const actorEmail = await loadActorEmail(adminId);
        await tx.platformAuditLog.create({
          data: {
            actorUserId: adminId,
            actorEmail,
            action: 'platform.plan.updated',
            resourceType: 'plan',
            resourceId: tier,
            before: {
              name: before.name,
              monthlyUsd: before.monthlyUsd === null ? null : Number(before.monthlyUsd),
            } as never,
            after: body as never,
            ip: request.ip,
          },
        });

        return {
          tier: updated.tier,
          name: updated.name,
          limits: updated.limits,
          monthlyUsd: updated.monthlyUsd === null ? null : Number(updated.monthlyUsd),
          isPublic: updated.isPublic,
        };
      });
    },
  );

  // =========================================================================
  // 平台统计
  // =========================================================================

  router.get(
    '/admin/stats',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '平台统计',
        description:
          '营收、成本、毛利、租户与用户规模、用量趋势。\n\n' +
          '成本口径：usage_daily.costUsd（按调用时刻的价格表核算）。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          days: z.coerce.number().int().min(1).max(365).default(30),
        }),
        response: {
          200: z.object({
            tenants: z.object({
              total: z.number().int(),
              active: z.number().int(),
              suspended: z.number().int(),
              newInPeriod: z.number().int(),
            }),
            users: z.object({
              total: z.number().int(),
              platformAdmins: z.number().int(),
            }),
            revenue: z.object({
              /** 期间内已支付账单总额 */
              paidUsd: z.number(),
              /** 未支付账单总额（应收） */
              outstandingUsd: z.number(),
            }),
            cost: z.object({
              /** 期间内模型成本 */
              modelCostUsd: z.number(),
              /** 毛利 = 已支付收入 - 成本（粗略，未考虑预付款） */
              grossMarginUsd: z.number(),
              grossMarginPercent: z.number(),
            }),
            usage: z.object({
              tokens: z.number(),
              runs: z.number().int(),
            }),
            series: z.array(
              z.object({
                day: z.string(),
                tokens: z.number(),
                costUsd: z.number(),
              }),
            ),
            topTenantsByCost: z.array(
              z.object({
                tenantId: z.string(),
                name: z.string(),
                costUsd: z.number(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const { days } = request.query;
      const since = new Date(Date.now() - days * 24 * 3600 * 1000);

      return withBypass(async (tx) => {
        const [
          tenantGroups,
          newTenants,
          userStats,
          invoiceStats,
          usageTotals,
          usageSeries,
          costByTenant,
        ] = await Promise.all([
          tx.tenant.groupBy({ by: ['status'], _count: { _all: true } }),
          tx.tenant.count({ where: { createdAt: { gte: since } } }),
          Promise.all([tx.user.count(), tx.user.count({ where: { isPlatformAdmin: true } })]),
          Promise.all([
            tx.invoice.aggregate({
              where: { status: 'PAID', paidAt: { gte: since } },
              _sum: { totalUsd: true },
            }),
            tx.invoice.aggregate({
              where: { status: 'OPEN' },
              _sum: { totalUsd: true },
            }),
          ]),
          tx.usageDaily.aggregate({
            where: { day: { gte: since } },
            _sum: { quantity: true, costUsd: true },
          }),
          tx.usageDaily.groupBy({
            by: ['day'],
            where: { day: { gte: since } },
            _sum: { quantity: true, costUsd: true },
            orderBy: { day: 'asc' },
          }),
          tx.usageDaily.groupBy({
            by: ['tenantId'],
            where: { day: { gte: since } },
            _sum: { costUsd: true },
            orderBy: { _sum: { costUsd: 'desc' } },
            take: 5,
          }),
        ]);

        const totalTenants = tenantGroups.reduce((sum, g) => sum + g._count._all, 0);
        const paidUsd = Number(invoiceStats[0]._sum.totalUsd ?? 0);
        const outstandingUsd = Number(invoiceStats[1]._sum.totalUsd ?? 0);
        const modelCostUsd = Number(usageTotals._sum.costUsd ?? 0);
        const grossMarginUsd = paidUsd - modelCostUsd;

        // 取 top 租户的名字（一次查询，避免 N+1）
        const topIds = costByTenant.map((row) => row.tenantId);
        const names = await tx.tenant.findMany({
          where: { id: { in: topIds } },
          select: { id: true, name: true },
        });
        const nameMap = new Map(names.map((n) => [n.id, n.name]));

        // 运行次数：从 runs 表按天统计
        const runsInPeriod = await tx.run.count({ where: { createdAt: { gte: since } } });

        return {
          tenants: {
            total: totalTenants,
            active: tenantGroups.find((g) => g.status === 'ACTIVE')?._count._all ?? 0,
            suspended: tenantGroups.find((g) => g.status === 'SUSPENDED')?._count._all ?? 0,
            newInPeriod: newTenants,
          },
          users: { total: userStats[0], platformAdmins: userStats[1] },
          revenue: { paidUsd, outstandingUsd },
          cost: {
            modelCostUsd,
            grossMarginUsd,
            grossMarginPercent:
              paidUsd > 0 ? Math.round((grossMarginUsd / paidUsd) * 1000) / 10 : 0,
          },
          usage: {
            tokens: Number(usageTotals._sum.quantity ?? 0),
            runs: runsInPeriod,
          },
          series: usageSeries.map((row) => ({
            day: row.day.toISOString().slice(0, 10),
            tokens: Number(row._sum.quantity ?? 0),
            costUsd: Number(row._sum.costUsd ?? 0),
          })),
          topTenantsByCost: costByTenant.map((row) => ({
            tenantId: row.tenantId,
            name: nameMap.get(row.tenantId) ?? '（已删除）',
            costUsd: Number(row._sum.costUsd ?? 0),
          })),
        };
      });
    },
  );

  // =========================================================================
  // 跨租户审计
  // =========================================================================

  router.get(
    '/admin/audit-logs',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '跨租户审计日志',
        description:
          '平台运维用：查看所有租户的审计记录，可按租户过滤。\n\n' +
          '与租户内的 /v1/audit-logs 区别：那个只看自己租户，这个看全部。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          tenantId: z.string().optional(),
          action: z.string().max(100).optional(),
          /** 只看平台级操作（platform. 前缀） */
          platformOnly: z.coerce.boolean().default(false),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                tenantId: z.string(),
                tenantName: z.string().nullable(),
                action: z.string(),
                resourceType: z.string(),
                resourceId: z.string().nullable(),
                actorType: z.string(),
                actorUserId: z.string().nullable(),
                actorEmail: z.string().nullable(),
                ip: z.string().nullable(),
                createdAt: z.string().datetime(),
              }),
            ),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      const { tenantId, action, platformOnly, limit, cursor } = request.query;

      return withBypass(async (tx) => {
        // 数据源：platform_audit_logs（平台级操作）。
        //
        // 为什么不查 audit_logs：
        //   平台操作不再写入租户审计（避免跨租户信息泄露）。
        //   历史上曾有部分记录写进了 audit_logs，那些记录仍可通过
        //   租户内的 /v1/audit-logs 查到 —— 这里只展示新的平台审计。
        const where = {
          ...(tenantId ? { targetTenantId: tenantId } : {}),
          ...(action ? { action } : {}),
          ...(platformOnly ? { action: { startsWith: 'platform.' } } : {}),
        };

        const [total, rows] = await Promise.all([
          tx.platformAuditLog.count({ where }),
          tx.platformAuditLog.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              targetTenantId: true,
              action: true,
              resourceType: true,
              resourceId: true,
              actorUserId: true,
              actorEmail: true,
              ip: true,
              createdAt: true,
            },
          }),
        ]);

        // 目标租户名：一次查询拿全，避免 N+1
        const targetIds = [
          ...new Set(rows.map((r) => r.targetTenantId).filter(Boolean)),
        ] as string[];
        const tenants = await tx.tenant.findMany({
          where: { id: { in: targetIds } },
          select: { id: true, name: true },
        });
        const nameMap = new Map(tenants.map((t) => [t.id, t.name]));

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => ({
            id: row.id,
            tenantId: row.targetTenantId ?? '',
            tenantName: row.targetTenantId ? (nameMap.get(row.targetTenantId) ?? null) : null,
            action: row.action,
            resourceType: row.resourceType,
            resourceId: row.resourceId,
            actorType: 'user',
            actorUserId: row.actorUserId,
            actorEmail: row.actorEmail,
            ip: row.ip,
            createdAt: row.createdAt.toISOString(),
          })),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
        };
      });
    },
  );
};
