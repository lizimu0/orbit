import { withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { getUsageSnapshot } from '../../lib/quota.js';
import { authenticate, skipIfApiKey } from '../../middleware/auth.js';
import { requireTenantId, resolveTenant } from '../../middleware/tenant.js';

/**
 * 用量查询。
 *
 * 读 usage_daily（汇总表）而不是 usage_events（事实表）：
 *   事实表按天增长，SUM 会随数据量线性变慢；
 *   汇总表是「租户×项目×类型×天」，命中索引后是常数级。
 *
 * 事实表仍然保留，用于「客户质疑金额时逐条对账」——
 * 那是低频查询，慢一点可接受。
 */

const querySchema = z.object({
  /** 天数窗口，默认 30 天 */
  days: z.coerce.number().int().min(1).max(365).default(30),
  projectId: z.string().min(1).optional(),
});

const summaryResponseSchema = z.object({
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  /** 本月已用（与配额同口径） */
  tokensUsed: z.number().int(),
  runsUsed: z.number().int(),
  costUsd: z.number(),
  quota: z.object({
    llmTokensPerMonth: z.number().int(),
    runsPerMonth: z.number().int(),
    tokensPercent: z.number(),
    runsPercent: z.number(),
  }),
  /** 按天的趋势（仅窗口内） */
  series: z.array(
    z.object({
      day: z.string(),
      inputTokens: z.number().int(),
      outputTokens: z.number().int(),
      costUsd: z.number(),
    }),
  ),
  /** 按模型拆分，便于发现「哪个模型在烧钱」 */
  byModel: z.array(
    z.object({
      model: z.string(),
      quantity: z.number().int(),
      costUsd: z.number(),
    }),
  ),
});

export const usageRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  router.get(
    '/usage',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant)],
      schema: {
        tags: ['usage'],
        summary: '用量与配额',
        description:
          '返回本月已用量、配额上限、按天趋势与按模型成本。\n\n' +
          '成本口径：按调用发生的时刻查 model_prices 表（effectiveFrom 生效），' +
          '因此月中改价不会影响上半月的账单。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: querySchema,
        response: { 200: summaryResponseSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { days, projectId } = request.query;

      const snapshot = await getUsageSnapshot(tenantId);

      // 窗口起点：从今天往前 days 天
      const windowStart = new Date();
      windowStart.setUTCDate(windowStart.getUTCDate() - days);
      windowStart.setUTCHours(0, 0, 0, 0);

      const { series, byModel, totalCost } = await withTenant(tenantId, async (tx) => {
        const scoped = {
          tenantId,
          day: { gte: windowStart },
          ...(projectId ? { projectId } : {}),
        };

        // 按天聚合（需要把不同 kind 分开算）
        const daily = await tx.usageDaily.findMany({
          where: scoped,
          select: { day: true, kind: true, quantity: true, costUsd: true },
          orderBy: { day: 'asc' },
        });

        const dayMap = new Map<
          string,
          { inputTokens: number; outputTokens: number; costUsd: number }
        >();

        for (const row of daily) {
          const key = row.day.toISOString().slice(0, 10);
          const entry = dayMap.get(key) ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
          const quantity = Number(row.quantity);
          const cost = Number(row.costUsd);

          if (row.kind === 'LLM_INPUT_TOKENS') entry.inputTokens += quantity;
          else if (row.kind === 'LLM_OUTPUT_TOKENS') entry.outputTokens += quantity;
          entry.costUsd += cost;

          dayMap.set(key, entry);
        }

        // 按模型拆分：走事实表（汇总表没有 model 维度）
        const modelRows = await tx.usageEvent.groupBy({
          by: ['model'],
          where: {
            tenantId,
            occurredAt: { gte: windowStart },
            ...(projectId ? { projectId } : {}),
            model: { not: null },
          },
          _sum: { quantity: true, costUsd: true },
          orderBy: { _sum: { costUsd: 'desc' } },
          take: 10,
        });

        const totalCost = daily.reduce((sum, row) => sum + Number(row.costUsd), 0);

        return {
          series: [...dayMap.entries()].map(([day, value]) => ({
            day,
            inputTokens: value.inputTokens,
            outputTokens: value.outputTokens,
            costUsd: roundUsd(value.costUsd),
          })),
          byModel: modelRows.map((row) => ({
            model: row.model ?? '(未指定)',
            quantity: Number(row._sum.quantity ?? 0),
            costUsd: roundUsd(Number(row._sum.costUsd ?? 0)),
          })),
          totalCost,
        };
      });

      return {
        periodStart: snapshot.periodStart.toISOString(),
        periodEnd: snapshot.periodEnd.toISOString(),
        tokensUsed: snapshot.tokensUsed,
        runsUsed: snapshot.runsUsed,
        costUsd: roundUsd(totalCost),
        quota: {
          llmTokensPerMonth: snapshot.limits.llmTokensPerMonth,
          runsPerMonth: snapshot.limits.runsPerMonth,
          tokensPercent: snapshot.tokensPercent,
          runsPercent: snapshot.runsPercent,
        },
        series,
        byModel,
      };
    },
  );

  /**
   * 逐条对账。
   *
   * 客户质疑「这笔 37 块是怎么来的」时，必须能一条条列出来。
   * 这个接口走事实表——慢一点，但这是低频查询。
   */
  router.get(
    '/usage/events',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant)],
      schema: {
        tags: ['usage'],
        summary: '用量明细（对账用）',
        description: '逐条返回计费事实，用于客户对账或内部审计。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(200).default(50),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                kind: z.string(),
                quantity: z.number(),
                unitCostUsd: z.number(),
                costUsd: z.number(),
                provider: z.string().nullable(),
                model: z.string().nullable(),
                runId: z.string().nullable(),
                occurredAt: z.string().datetime(),
              }),
            ),
            nextCursor: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { limit, cursor } = request.query;

      return withTenant(tenantId, async (tx) => {
        const rows = await tx.usageEvent.findMany({
          where: { tenantId },
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          take: limit,
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          select: {
            id: true,
            kind: true,
            quantity: true,
            unitCostUsd: true,
            costUsd: true,
            provider: true,
            model: true,
            runId: true,
            occurredAt: true,
          },
        });

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => ({
            id: row.id,
            kind: row.kind,
            quantity: Number(row.quantity),
            unitCostUsd: Number(row.unitCostUsd),
            costUsd: Number(row.costUsd),
            provider: row.provider,
            model: row.model,
            runId: row.runId,
            occurredAt: row.occurredAt.toISOString(),
          })),
          nextCursor: rows.length === limit && last ? last.id : null,
        };
      });
    },
  );
};

/** 与账务口径一致：保留 6 位小数 */
function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
