import { generateInvoice, lastMonthStart, withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ForbiddenError, NotFoundError } from '../../lib/errors.js';
import { authenticate } from '../../middleware/auth.js';
import { requireRole, requireTenantId, resolveTenant } from '../../middleware/tenant.js';

/**
 * 账单查询与手工出账。
 *
 * 设计约束：
 *   1. **账单只读**：已发出的账单不能修改（财务合规）。
 *      需要调整时生成 credit note（后续），而不是改原账单。
 *   2. **手工出账只允许 ADMIN/OWNER**：出账会产生真实应付金额。
 *   3. **明细必须完整**：lineItems 是计算快照，退款/客诉时逐项复算的依据。
 */

/** 账单明细项（与 worker 的 billing-calc 保持一致） */
const lineItemSchema = z.object({
  kind: z.enum(['subscription', 'model_usage', 'overage', 'discount', 'adjustment']),
  description: z.string(),
  quantity: z.number().optional(),
  unitPrice: z.number().optional(),
  amountUsd: z.number(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const invoiceSchema = z.object({
  id: z.string(),
  number: z.string(),
  status: z.enum(['DRAFT', 'OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE']),
  subtotalUsd: z.number(),
  taxUsd: z.number(),
  totalUsd: z.number(),
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  lineItems: z.array(lineItemSchema),
  dueAt: z.string().datetime().nullable(),
  paidAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

export const billingRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // -------------------------------------------------------------------------
  // 账单列表
  // -------------------------------------------------------------------------
  router.get(
    '/billing/invoices',
    {
      preHandler: [authenticate, resolveTenant],
      schema: {
        tags: ['billing'],
        summary: '账单列表',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          status: z.enum(['DRAFT', 'OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE']).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(24),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(invoiceSchema),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
            /** 未付总额：让用户一眼看到「欠多少钱」 */
            outstandingUsd: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { status, limit, cursor } = request.query;

      return withTenant(tenantId, async (tx) => {
        const where = { tenantId, ...(status ? { status } : {}) };

        const [total, rows, outstanding] = await Promise.all([
          tx.invoice.count({ where }),
          tx.invoice.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            orderBy: [{ periodStart: 'desc' }, { id: 'desc' }],
          }),
          // 未付金额：OPEN 状态的总额
          tx.invoice.aggregate({
            where: { tenantId, status: 'OPEN' },
            _sum: { totalUsd: true },
          }),
        ]);

        const last = rows[rows.length - 1];
        return {
          items: rows.map(toInvoiceDto),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
          outstandingUsd: Number(outstanding._sum.totalUsd ?? 0),
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 账单详情
  // -------------------------------------------------------------------------
  router.get(
    '/billing/invoices/:invoiceId',
    {
      preHandler: [authenticate, resolveTenant],
      schema: {
        tags: ['billing'],
        summary: '账单详情（含明细）',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ invoiceId: z.string().min(1) }),
        response: { 200: invoiceSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);

      return withTenant(tenantId, async (tx) => {
        const invoice = await tx.invoice.findFirst({
          where: { id: request.params.invoiceId, tenantId },
        });
        if (!invoice) throw new NotFoundError('账单不存在');
        return toInvoiceDto(invoice);
      });
    },
  );

  // -------------------------------------------------------------------------
  // 手工出账（管理员触发）
  //
  // 为什么需要它：月结任务自动跑，但如果某租户的用量延迟上报、
  // 或需要立即给客户开票，就得有手动入口。幂等由 worker 保证。
  // -------------------------------------------------------------------------
  router.post(
    '/billing/invoices',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['billing'],
        summary: '手工生成账单',
        description:
          '按月生成。**幂等**：同周期已有账单时返回已存在的那张，不会重复出账。\n\n' +
          '`dryRun=true` 只计算不写库，用于核对金额。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          /** 周期所属月份（ISO 日期，取该月 1 日）；缺省为上一个月 */
          periodStart: z.string().datetime().optional(),
          /** 租户侧只能预览：正式出账由系统按月执行 */
          dryRun: z.boolean().default(true),
        }),
        response: {
          201: invoiceSchema,
          200: z.object({
            created: z.literal(false),
            reason: z.string(),
            /** dryRun 时给出预估明细 */
            preview: z
              .object({
                totalUsd: z.number(),
                lineItems: z.array(lineItemSchema),
              })
              .optional(),
          }),
        },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);
      const { periodStart, dryRun } = request.body;

      /**
       * ⚠️ 租户侧**只能 dryRun**。
       *
       * 正式出账必须由月结任务（或平台管理员）触发。理由：
       *   - 账单不可变：先开一张 $0 账单就能把当月后续用量永久锁死
       *     （月结时命中幂等检查直接跳过），等于免费使用模型。
       *   - 月份边界由服务端决定更可靠：允许客户端传任意 periodStart
       *     会引入"提前给未来月出账"这类越权。
       *
       * 函数层（generateInvoice）也有「周期未结束不许正式出账」的兜底，
       * 这里是权限层的纵深防御。
       */
      if (!dryRun) {
        throw new ForbiddenError('正式出账由系统按月自动执行，租户侧只能使用 dryRun 预览金额。', {
          reason: 'manual_invoice_forbidden',
        });
      }

      // 账单生成逻辑在 @orbit/db：与月结任务共用同一实现，
      // 避免 api 依赖 worker 的源码树（会造成构建耦合）
      const result = await generateInvoice({
        tenantId,
        periodStart: periodStart ? new Date(periodStart) : lastMonthStart(),
        ...(dryRun ? { dryRun: true } : {}),
      });

      if (!result.created) {
        // 已存在或应付为 0：返回 200 说明原因，而不是报错
        return reply.status(200).send({
          created: false as const,
          reason: dryRun ? '干跑模式，未写入' : '该周期已出账或应付为 0',
          ...(result.preview
            ? {
                preview: {
                  totalUsd: result.preview.totalUsd,
                  lineItems: result.preview.lineItems as unknown as z.infer<
                    typeof lineItemSchema
                  >[],
                },
              }
            : {}),
        });
      }

      // 重新读出完整账单（generateInvoiceForTenant 返回的是摘要）
      const invoice = await withTenant(tenantId, async (tx) => {
        const found = await tx.invoice.findFirst({
          where: { id: result.invoiceId ?? '' },
        });
        if (!found) throw new NotFoundError('账单生成后读取失败');
        return found;
      });

      return reply.status(201).send(toInvoiceDto(invoice));
    },
  );
};

function toInvoiceDto(invoice: {
  id: string;
  number: string;
  status: string;
  subtotalUsd: unknown;
  taxUsd: unknown;
  totalUsd: unknown;
  periodStart: Date;
  periodEnd: Date;
  lineItems: unknown;
  dueAt: Date | null;
  paidAt: Date | null;
  createdAt: Date;
}): z.infer<typeof invoiceSchema> {
  return {
    id: invoice.id,
    number: invoice.number,
    status: invoice.status as 'DRAFT' | 'OPEN' | 'PAID' | 'VOID' | 'UNCOLLECTIBLE',
    subtotalUsd: Number(invoice.subtotalUsd),
    taxUsd: Number(invoice.taxUsd),
    totalUsd: Number(invoice.totalUsd),
    periodStart: invoice.periodStart.toISOString(),
    periodEnd: invoice.periodEnd.toISOString(),
    lineItems: Array.isArray(invoice.lineItems)
      ? (invoice.lineItems as z.infer<typeof lineItemSchema>[])
      : [],
    dueAt: invoice.dueAt?.toISOString() ?? null,
    paidAt: invoice.paidAt?.toISOString() ?? null,
    createdAt: invoice.createdAt.toISOString(),
  };
}
