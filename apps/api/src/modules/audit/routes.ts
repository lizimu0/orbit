import { withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { NotFoundError } from '../../lib/errors.js';
import { assertPlanFeature } from '../../lib/quota.js';
import { authenticate } from '../../middleware/auth.js';
import { requireRole, requireTenantId, resolveTenant } from '../../middleware/tenant.js';
import { csvEscape } from './csv.js';

/**
 * 审计日志查询与导出。
 *
 * 为什么需要它：
 *   audit_logs 表建了很久，但此前**只有账单生成在写**，
 *   而且没有任何查询接口 —— 表是空的，也看不到。审计功能形同虚设。
 *
 * 设计要点：
 *   1. **只读 + 只允许 ADMIN/OWNER**
 *      普通成员不该能审计别人。审计日志本身可能包含敏感信息（IP、UA）。
 *   2. **导出是 CSV 而不是 JSON**
 *      审计场景的实际需求是「给合规团队一个能导入 Excel 的文件」。
 *   3. **不可修改**
 *      audit_logs 有 append-only 触发器，这里不提供任何写接口。
 *   4. **分页用游标**
 *      审计量大，offset 分页在深页会越来越慢。
 */

const querySchema = z.object({
  /** 按动作过滤，如 auth.login.failed */
  action: z.string().max(100).optional(),
  /** 按资源类型过滤，如 api_key */
  resourceType: z.string().max(100).optional(),
  /** 按操作者过滤 */
  actorUserId: z.string().max(100).optional(),
  /** 起始时间（含） */
  from: z.string().datetime().optional(),
  /** 结束时间（不含） */
  to: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

const auditEntrySchema = z.object({
  id: z.string(),
  action: z.string(),
  resourceType: z.string(),
  resourceId: z.string().nullable(),
  actorType: z.string(),
  actorUserId: z.string().nullable(),
  actorName: z.string().nullable(),
  actorEmail: z.string().nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  before: z.unknown().nullable(),
  after: z.unknown().nullable(),
  createdAt: z.string().datetime(),
});

export const auditRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // -------------------------------------------------------------------------
  // 查询
  // -------------------------------------------------------------------------
  router.get(
    '/audit-logs',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['audit'],
        summary: '审计日志',
        description:
          '安全相关操作的完整记录（登录、密钥变更、Webhook 变更等）。\n\n' +
          '审计日志是 **append-only** 的：只能查询与导出，无法修改或删除。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: querySchema,
        response: {
          200: z.object({
            items: z.array(auditEntrySchema),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { action, resourceType, actorUserId, from, to, limit, cursor } = request.query;

      const where = {
        tenantId,
        ...(action ? { action } : {}),
        ...(resourceType ? { resourceType } : {}),
        ...(actorUserId ? { actorUserId } : {}),
        ...(from || to
          ? {
              createdAt: {
                ...(from ? { gte: new Date(from) } : {}),
                ...(to ? { lt: new Date(to) } : {}),
              },
            }
          : {}),
      };

      return withTenant(tenantId, async (tx) => {
        const [total, rows] = await Promise.all([
          tx.auditLog.count({ where }),
          tx.auditLog.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            // 新的在前：审计查看总是「最近发生了什么」
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              action: true,
              resourceType: true,
              resourceId: true,
              actorType: true,
              actorUserId: true,
              ip: true,
              userAgent: true,
              before: true,
              after: true,
              createdAt: true,
              actorUser: { select: { name: true, email: true } },
            },
          }),
        ]);

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => ({
            id: row.id,
            action: row.action,
            resourceType: row.resourceType,
            resourceId: row.resourceId,
            actorType: row.actorType,
            actorUserId: row.actorUserId,
            actorName: row.actorUser?.name ?? null,
            actorEmail: row.actorUser?.email ?? null,
            ip: row.ip,
            userAgent: row.userAgent,
            before: row.before,
            after: row.after,
            createdAt: row.createdAt.toISOString(),
          })),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 单条详情
  // -------------------------------------------------------------------------
  router.get(
    '/audit-logs/:entryId',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['audit'],
        summary: '审计详情',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ entryId: z.string().min(1) }),
        response: { 200: auditEntrySchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);

      return withTenant(tenantId, async (tx) => {
        const row = await tx.auditLog.findFirst({
          where: { id: request.params.entryId, tenantId },
          select: {
            id: true,
            action: true,
            resourceType: true,
            resourceId: true,
            actorType: true,
            actorUserId: true,
            ip: true,
            userAgent: true,
            before: true,
            after: true,
            createdAt: true,
            actorUser: { select: { name: true, email: true } },
          },
        });
        if (!row) throw new NotFoundError('审计记录不存在');

        return {
          id: row.id,
          action: row.action,
          resourceType: row.resourceType,
          resourceId: row.resourceId,
          actorType: row.actorType,
          actorUserId: row.actorUserId,
          actorName: row.actorUser?.name ?? null,
          actorEmail: row.actorUser?.email ?? null,
          ip: row.ip,
          userAgent: row.userAgent,
          before: row.before,
          after: row.after,
          createdAt: row.createdAt.toISOString(),
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 导出 CSV
  //
  // 为什么是 CSV：审计的消费方是合规团队与 Excel，不是程序。
  // JSON 导出还得他们自己转格式。
  // -------------------------------------------------------------------------
  router.get(
    '/audit-logs/export',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['audit'],
        summary: '导出审计日志（CSV）',
        description: '导出上限 10000 条（防止一次导出把内存打爆）。超过时请用时间范围分段导出。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: querySchema.omit({ limit: true, cursor: true }),
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);

      /**
       * ⚠️ **导出是付费功能，必须校验套餐（第十四轮）。**
       *
       *   `planAllows(tier, 'auditExport')` 早就在 quota.ts 里写好了，
       *   但**全仓库零调用方** —— 定价承诺从未被执行。
       *   路由此前只检查 `OWNER/ADMIN` 角色，免费租户的 OWNER 也能导出全量 CSV。
       *
       *   注意权限与套餐是**两个独立维度**：
       *     · 角色决定"这个人能不能看审计"
       *     · 套餐决定"这个租户买没买导出能力"
       *   两者都要过。
       */
      await assertPlanFeature(tenantId, 'auditExport');

      const { action, resourceType, actorUserId, from, to } = request.query;

      const EXPORT_LIMIT = 10_000;

      const where = {
        tenantId,
        ...(action ? { action } : {}),
        ...(resourceType ? { resourceType } : {}),
        ...(actorUserId ? { actorUserId } : {}),
        ...(from || to
          ? {
              createdAt: {
                ...(from ? { gte: new Date(from) } : {}),
                ...(to ? { lt: new Date(to) } : {}),
              },
            }
          : {}),
      };

      const rows = await withTenant(tenantId, async (tx) =>
        tx.auditLog.findMany({
          where,
          take: EXPORT_LIMIT,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            id: true,
            action: true,
            resourceType: true,
            resourceId: true,
            actorType: true,
            actorUserId: true,
            ip: true,
            userAgent: true,
            createdAt: true,
            actorUser: { select: { email: true } },
          },
        }),
      );

      const header = [
        '时间(UTC)',
        '动作',
        '资源类型',
        '资源ID',
        '操作者类型',
        '操作者邮箱',
        'IP',
        'User-Agent',
        '记录ID',
      ];

      const lines = [header.map(csvEscape).join(',')];
      for (const row of rows) {
        lines.push(
          [
            row.createdAt.toISOString(),
            row.action,
            row.resourceType,
            row.resourceId ?? '',
            row.actorType,
            row.actorUser?.email ?? '',
            row.ip ?? '',
            row.userAgent ?? '',
            row.id,
          ]
            .map((cell) => csvEscape(String(cell)))
            .join(','),
        );
      }

      // BOM：Excel 打开 UTF-8 CSV 时没有 BOM 会中文乱码。
      // 这是「导出给合规团队」场景必须处理的细节。
      const csv = `\uFEFF${lines.join('\r\n')}`;

      const filename = `audit-logs-${new Date().toISOString().slice(0, 10)}.csv`;

      return (
        reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header('content-disposition', `attachment; filename="${filename}"`)
          // 审计数据不该被中间层缓存
          .header('cache-control', 'no-store')
          .send(csv)
      );
    },
  );
};
