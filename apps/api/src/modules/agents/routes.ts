import { QUEUE_NAMES, RUN_ESTIMATED_TOKENS } from '@orbit/config';
import { queryBooleanWithDefault } from '@orbit/contracts';
import { withTenant } from '@orbit/db';
import { estimateTokens } from '@orbit/llm';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { getQueue } from '../../lib/queue.js';
import { holdQuota } from '../../lib/quota-hold.js';
import { assertRunQuotaInTx, lockTenantRunQuota } from '../../lib/quota.js';
import {
  authenticate,
  requireScope,
  resolveApiKeyProject,
  skipIfApiKey,
} from '../../middleware/auth.js';
import { requireTenantId, requireTenantWrite, resolveTenant } from '../../middleware/tenant.js';

/** 一次 Agent 运行的保守 token 估算下限 —— 定义在 @orbit/config，见其注释 */

/**
 * Agent 与运行管理。
 *
 * 核心约束：
 *   1. **运行必须异步**：Agent 可能要跑几十秒到几分钟（多轮模型调用 + 工具），
 *      同步等待会让 HTTP 连接超时、也无法重试。所以入队后立刻返回 202 + runId。
 *   2. **版本不可变**：发布后不能改；运行锁定版本，保证可复现。
 *      「改了 Agent 导致历史 run 无法重放」是这类产品最典型的翻车方式。
 *   3. **幂等键**：客户端重试用同一 idempotencyKey，不会重复执行、重复计费。
 */

// ---------------------------------------------------------------------------
// 图定义校验（与 worker 的 graph-engine 保持一致的最小校验）
// ---------------------------------------------------------------------------

const NODE_TYPES = [
  'llm',
  'tool',
  'retrieve',
  'condition',
  'loop',
  'approval',
  'transform',
] as const;

const graphNodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(NODE_TYPES),
  config: z.record(z.string(), z.unknown()).optional(),
});

const graphEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  when: z.enum(['true', 'false']).optional(),
  maxIterations: z.number().int().min(1).max(50).optional(),
});

const graphSchema = z
  .object({
    entry: z.string().min(1),
    nodes: z.array(graphNodeSchema).min(1).max(50),
    edges: z.array(graphEdgeSchema).max(100),
  })
  .superRefine((graph, ctx) => {
    const ids = new Set<string>();
    for (const node of graph.nodes) {
      if (ids.has(node.id)) {
        ctx.addIssue({ code: 'custom', message: `节点 id 重复：${node.id}` });
      }
      ids.add(node.id);
    }
    if (!ids.has(graph.entry)) {
      ctx.addIssue({ code: 'custom', message: `入口节点 ${graph.entry} 不存在` });
    }
    for (const edge of graph.edges) {
      if (!ids.has(edge.from)) {
        ctx.addIssue({
          code: 'custom',
          message: `边 ${edge.from}→${edge.to} 的起点不存在`,
        });
      }
      if (!ids.has(edge.to)) {
        ctx.addIssue({
          code: 'custom',
          message: `边 ${edge.from}→${edge.to} 的终点不存在`,
        });
      }
    }
  });

// ---------------------------------------------------------------------------
// 请求/响应契约
// ---------------------------------------------------------------------------

const createAgentSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  /** 可同时发布首版：给了 graph 就直接建 v1 并激活 */
  graph: graphSchema.optional(),
  systemPrompt: z.string().max(8000).optional(),
});

const publishVersionSchema = z.object({
  graph: graphSchema,
  systemPrompt: z.string().max(8000).optional(),
  /** 透传给执行引擎的配置（如 maxSteps） */
  config: z
    .object({
      maxSteps: z.number().int().min(1).max(100).optional(),
    })
    .optional(),
});

const agentSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']),
  activeVersionId: z.string().nullable(),
  activeVersion: z.number().int().nullable(),
  createdAt: z.string().datetime(),
});

const agentIdSchema = z.object({ agentId: z.string().min(1) });

const startRunSchema = z.object({
  agentId: z.string().min(1),
  input: z.record(z.string(), z.unknown()).default({}),
  /** 客户端幂等键：重试不会重复执行、重复计费 */
  idempotencyKey: z.string().min(1).max(128).optional(),
  /** 指定版本（默认用当前激活版本） */
  versionId: z.string().min(1).optional(),
});

const runViewSchema = z.object({
  id: z.string(),
  status: z.enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'AWAITING_APPROVAL']),
  agentVersionId: z.string().nullable(),
  /**
   * 已通过的审批次数。
   *
   * 前端在调用 `POST /runs/:id/approval` 时必须把它作为
   * `expectedApprovalSeq` 回传（第十二轮 P1-3）—— 否则无法识别
   * "针对上一个审批节点的迟到重试"，那个重试会错误地放行下一个节点。
   * 注意：审批的序号是 `approvalSeq + 1`（第一个节点是 1）。
   */
  approvalSeq: z.number().int().min(0),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costUsd: z.number(),
  latencyMs: z.number().int().nullable(),
  output: z.unknown().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable(),
  steps: z
    .array(
      z.object({
        nodeId: z.string(),
        kind: z.string(),
        status: z.string(),
        inputTokens: z.number().int(),
        outputTokens: z.number().int(),
        costUsd: z.number(),
        latencyMs: z.number().int().nullable(),
        errorMessage: z.string().nullable(),
        output: z.unknown().nullable(),
      }),
    )
    .optional(),
});

export const agentRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // -------------------------------------------------------------------------
  // 列表
  // -------------------------------------------------------------------------
  router.get(
    '/agents',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant), requireScope('runs:read')],
      schema: {
        tags: ['agents'],
        summary: 'Agent 列表',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          projectId: z.string().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
        response: {
          200: z.object({ items: z.array(agentSummarySchema), total: z.number().int() }),
        },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { limit } = request.query;
      const projectId = resolveApiKeyProject(request, request.query.projectId);

      return withTenant(tenantId, async (tx) => {
        const where = { tenantId, ...(projectId ? { projectId } : {}) };

        const [total, rows] = await Promise.all([
          tx.agent.count({ where }),
          tx.agent.findMany({
            where,
            take: limit,
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              name: true,
              description: true,
              status: true,
              activeVersionId: true,
              createdAt: true,
              versions: {
                where: { id: { not: undefined } },
                orderBy: { version: 'desc' },
                take: 1,
                select: { id: true, version: true },
              },
            },
          }),
        ]);

        return {
          items: rows.map((row) => {
            const activeVersion = row.activeVersionId
              ? row.versions.find((v) => v.id === row.activeVersionId)
              : undefined;
            return {
              id: row.id,
              name: row.name,
              description: row.description,
              status: row.status as 'DRAFT' | 'ACTIVE' | 'ARCHIVED',
              activeVersionId: row.activeVersionId,
              activeVersion: activeVersion?.version ?? null,
              createdAt: row.createdAt.toISOString(),
            };
          }),
          total,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 创建（可选同时发布首版）
  // -------------------------------------------------------------------------
  router.post(
    '/agents',
    {
      preHandler: [authenticate, resolveTenant, requireTenantWrite],
      schema: {
        tags: ['agents'],
        summary: '创建 Agent',
        description: '给了 graph 会直接发布 v1 并激活，否则创建为 DRAFT。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: createAgentSchema,
        response: { 201: agentSummarySchema },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      const input = request.body;

      const created = await withTenant(tenantId, async (tx) => {
        const project = await tx.project.findFirst({
          where: { id: input.projectId, tenantId },
          select: { id: true },
        });
        if (!project) throw new NotFoundError('项目不存在');

        const duplicate = await tx.agent.findFirst({
          where: { projectId: input.projectId, name: input.name },
          select: { id: true },
        });
        if (duplicate) {
          throw new AppError('CONFLICT', `该项目下已存在名为「${input.name}」的 Agent`, 409);
        }

        const agent = await tx.agent.create({
          data: {
            tenantId,
            projectId: input.projectId,
            name: input.name,
            description: input.description ?? null,
            status: input.graph ? 'ACTIVE' : 'DRAFT',
          },
          select: { id: true, createdAt: true },
        });

        let activeVersionId: string | null = null;
        let activeVersion: number | null = null;

        if (input.graph) {
          const version = await tx.agentVersion.create({
            data: {
              tenantId,
              agentId: agent.id,
              version: 1,
              graph: input.graph as never,
              systemPrompt: input.systemPrompt ?? null,
              config: {},
              publishedAt: new Date(),
            },
            select: { id: true, version: true },
          });
          await tx.agent.update({
            where: { id: agent.id },
            data: { activeVersionId: version.id },
          });
          activeVersionId = version.id;
          activeVersion = version.version;
        }

        return {
          id: agent.id,
          name: input.name,
          description: input.description ?? null,
          status: (input.graph ? 'ACTIVE' : 'DRAFT') as 'DRAFT' | 'ACTIVE',
          activeVersionId,
          activeVersion,
          createdAt: agent.createdAt.toISOString(),
        };
      });

      return reply.status(201).send(created);
    },
  );

  // -------------------------------------------------------------------------
  // 发布新版本（版本不可变）
  // -------------------------------------------------------------------------
  router.post(
    '/agents/:agentId/versions',
    {
      preHandler: [authenticate, resolveTenant, requireTenantWrite],
      schema: {
        tags: ['agents'],
        summary: '发布新版本',
        description:
          '版本发布后**不可修改**；运行会锁定版本，保证历史 run 可复现。\n\n' +
          '发布即激活：后续运行使用新版本，已入队的运行仍用旧版本。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: agentIdSchema,
        body: publishVersionSchema,
        response: { 201: agentSummarySchema },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      const created = await withTenant(tenantId, async (tx) => {
        const agent = await tx.agent.findFirst({
          where: { id: request.params.agentId, tenantId },
          select: { id: true, name: true, description: true, createdAt: true },
        });
        if (!agent) throw new NotFoundError('Agent 不存在');

        // 取当前最大版本号 + 1
        const latest = await tx.agentVersion.findFirst({
          where: { agentId: agent.id },
          orderBy: { version: 'desc' },
          select: { version: true },
        });

        const version = await tx.agentVersion.create({
          data: {
            tenantId,
            agentId: agent.id,
            version: (latest?.version ?? 0) + 1,
            graph: request.body.graph as never,
            systemPrompt: request.body.systemPrompt ?? null,
            config: (request.body.config ?? {}) as never,
            publishedAt: new Date(),
          },
          select: { id: true, version: true },
        });

        await tx.agent.update({
          where: { id: agent.id },
          data: { activeVersionId: version.id, status: 'ACTIVE' },
        });

        return {
          id: agent.id,
          name: agent.name,
          description: agent.description,
          status: 'ACTIVE' as const,
          activeVersionId: version.id,
          activeVersion: version.version,
          createdAt: agent.createdAt.toISOString(),
        };
      });

      return reply.status(201).send(created);
    },
  );

  // -------------------------------------------------------------------------
  // 启动运行（异步）
  // -------------------------------------------------------------------------
  router.post(
    '/runs',
    {
      preHandler: [
        authenticate,
        skipIfApiKey(resolveTenant),
        skipIfApiKey(requireTenantWrite),
        requireScope('runs:write'),
      ],
      schema: {
        tags: ['runs'],
        summary: '启动 Agent 运行',
        description:
          '**异步**：返回 202 + runId，实际执行在 worker。\n\n' +
          '幂等：同一 idempotencyKey 重复调用返回同一个 run，不会重复执行或计费。\n' +
          '用 `GET /v1/runs/:runId` 轮询状态，或订阅 `run.succeeded` / `run.failed` Webhook。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: startRunSchema,
        response: {
          202: z.object({ runId: z.string(), status: z.string(), deduplicated: z.boolean() }),
          200: z.object({ runId: z.string(), status: z.string(), deduplicated: z.boolean() }),
        },
      },
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);
      const input = request.body;
      const projectId = resolveApiKeyProject(request);

      /**
       * ⚠️ **Agent 链路必须自己校验配额。**
       *
       * 早期 `assertQuota` 只在 `POST /v1/chat` 调用 —— Agent 运行完全绕过配额：
       *   - `runsPerMonth` 不检查 → 免费版可以无限发起运行
       *   - `llmTokensPerMonth` 不检查 → 运行内部的 LLM 调用全部免费
       *   - 单次运行可执行最多 100 步 LLM 调用，成本远超一次对话
       *
       * 限流代码把配额称作"第二道防线"，但 Agent 这条链路是第一道防线
       * 都需要的地方 —— 这里不拦，后面没有任何地方会拦。
       *
       * 估算：2000 是下限。输入更长时按输入再加 1024 的预期输出，
       * 避免一次大任务只占 2000 token 的额度。
       */
      const inputText =
        typeof input.input === 'string' ? input.input : JSON.stringify(input.input ?? '');
      const estimatedTokens = Math.max(RUN_ESTIMATED_TOKENS, estimateTokens(inputText) + 1024);
      const hold = await holdQuota(tenantId, estimatedTokens);
      let handedOff = false;
      try {
        const result = await withTenant(tenantId, async (tx) => {
          const agent = await tx.agent.findFirst({
            where: { id: input.agentId, tenantId, ...(projectId ? { projectId } : {}) },
            select: {
              id: true,
              projectId: true,
              activeVersionId: true,
              status: true,
            },
          });
          if (!agent) throw new NotFoundError('Agent 不存在');

          const versionId = input.versionId ?? agent.activeVersionId;
          if (!versionId) {
            throw new AppError(
              'AGENT_NOT_PUBLISHED',
              '该 Agent 还没有已发布的版本，请先发布一个版本',
              409,
            );
          }

          const version = await tx.agentVersion.findFirst({
            where: { id: versionId, agentId: agent.id },
            select: { id: true },
          });
          if (!version) throw new NotFoundError('指定的版本不存在');

          // 幂等快路径：已存在的同 key 直接返回
          const findExistingRun = () =>
            input.idempotencyKey
              ? tx.run.findFirst({
                  where: {
                    tenantId,
                    idempotencyKey: input.idempotencyKey,
                    ...(projectId ? { projectId } : {}),
                  },
                  select: { id: true, status: true },
                })
              : Promise.resolve(null);

          const existingBeforeLock = await findExistingRun();
          if (existingBeforeLock) {
            return {
              runId: existingBeforeLock.id,
              status: existingBeforeLock.status,
              deduplicated: true,
            };
          }

          // 租户级事务咨询锁：串行化同租户的 run 创建，消除 runsPerMonth 并发超卖（docs/10 §6 #1）。
          // 锁内先复查幂等键（避免并发同 key 重复写入或误报 402），再复检本月运行次数。
          await lockTenantRunQuota(tx, tenantId);
          const existingAfterLock = await findExistingRun();
          if (existingAfterLock) {
            return {
              runId: existingAfterLock.id,
              status: existingAfterLock.status,
              deduplicated: true,
            };
          }
          await assertRunQuotaInTx(tx, tenantId);

          const run = await tx.run.create({
            data: {
              tenantId,
              projectId: agent.projectId,
              agentId: agent.id,
              agentVersionId: version.id,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
              status: 'QUEUED',
              input: input.input as never,
            },
            select: { id: true },
          });

          return { runId: run.id, status: 'QUEUED', deduplicated: false };
        });

        // 入队在事务外：事务回滚时不该有任务发出
        if (!result.deduplicated) {
          try {
            await getQueue(QUEUE_NAMES.AGENT_RUN).add(
              'run',
              {
                runId: result.runId,
                tenantId,
                quotaHoldTokens: hold.tokens,
                quotaHoldKey: hold.key,
              },
              { jobId: `run_${result.runId}` },
            );
            handedOff = hold.tokens > 0;
          } catch (error) {
            // ⚠️ 入队失败必须把 run 标记为 FAILED。
            //
            // 数据库记录已提交（状态 QUEUED），但任务没进队列 ——
            // 如果不处理，这个 run 会**永远停在 QUEUED**：
            // 没有 worker 会捡它，用户看到"排队中"一直转，
            // 排查时也找不到任何错误（因为 API 返回的是 202 成功）。
            //
            // 用 withTenant 更新（run 表有 RLS），失败也不掩盖原始错误。
            await withTenant(tenantId, async (tx) => {
              await tx.run.update({
                where: { id: result.runId },
                data: {
                  status: 'FAILED',
                  errorCode: 'QUEUE_UNAVAILABLE',
                  errorMessage: '任务投递失败（队列不可用）。请稍后重试。',
                  endedAt: new Date(),
                },
              });
            }).catch(() => undefined);

            throw new AppError(
              'QUEUE_UNAVAILABLE',
              `运行已创建但任务投递失败：${error instanceof Error ? error.message : String(error)}`,
              503,
            );
          }
        }

        return reply.status(result.deduplicated ? 200 : 202).send(result);
      } finally {
        if (!handedOff) await hold.release();
      }
    },
  );

  // -------------------------------------------------------------------------
  // 运行列表
  //
  // 为什么需要它：详情接口要 runId，但用户从「这个 Agent 最近跑得怎么样」
  // 出发时并不知道 runId。列表页是排障与观察的入口。
  // -------------------------------------------------------------------------
  router.get(
    '/runs',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant), requireScope('runs:read')],
      schema: {
        tags: ['runs'],
        summary: '运行列表',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          agentId: z.string().min(1).optional(),
          status: z
            .enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'AWAITING_APPROVAL'])
            .optional(),
          limit: z.coerce.number().int().min(1).max(100).default(30),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                agentId: z.string().nullable(),
                agentName: z.string().nullable(),
                status: z.string(),
                inputTokens: z.number().int(),
                outputTokens: z.number().int(),
                costUsd: z.number(),
                latencyMs: z.number().int().nullable(),
                createdAt: z.string().datetime(),
                endedAt: z.string().datetime().nullable(),
                errorMessage: z.string().nullable(),
              }),
            ),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { agentId, status, limit, cursor } = request.query;
      const projectId = resolveApiKeyProject(request);

      return withTenant(tenantId, async (tx) => {
        const where = {
          tenantId,
          ...(projectId ? { projectId } : {}),
          ...(agentId ? { agentId } : {}),
          ...(status ? { status } : {}),
        };

        const [total, rows] = await Promise.all([
          tx.run.count({ where }),
          tx.run.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              agentId: true,
              status: true,
              inputTokens: true,
              outputTokens: true,
              costUsd: true,
              latencyMs: true,
              createdAt: true,
              endedAt: true,
              errorMessage: true,
              agent: { select: { name: true } },
            },
          }),
        ]);

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => ({
            id: row.id,
            agentId: row.agentId,
            agentName: row.agent?.name ?? null,
            status: row.status,
            inputTokens: row.inputTokens,
            outputTokens: row.outputTokens,
            costUsd: Number(row.costUsd),
            latencyMs: row.latencyMs,
            createdAt: row.createdAt.toISOString(),
            endedAt: row.endedAt?.toISOString() ?? null,
            errorMessage: row.errorMessage,
          })),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 查询运行（含步骤）
  // -------------------------------------------------------------------------
  router.get(
    '/runs/:runId',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant), requireScope('runs:read')],
      schema: {
        tags: ['runs'],
        summary: '运行详情（含每步用量与成本）',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ runId: z.string().min(1) }),
        querystring: z.object({ includeSteps: queryBooleanWithDefault(true) }),
        response: { 200: runViewSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { runId } = request.params;
      const projectId = resolveApiKeyProject(request);

      return withTenant(tenantId, async (tx) => {
        const run = await tx.run.findFirst({
          where: { id: runId, tenantId, ...(projectId ? { projectId } : {}) },
          select: {
            id: true,
            status: true,
            agentVersionId: true,
            // 前端审批时需要它拼 expectedApprovalSeq（第十二轮 P1-3）
            approvalSeq: true,
            inputTokens: true,
            outputTokens: true,
            costUsd: true,
            latencyMs: true,
            output: true,
            errorCode: true,
            errorMessage: true,
            createdAt: true,
            endedAt: true,
          },
        });
        if (!run) throw new NotFoundError('运行不存在');

        const steps = request.query.includeSteps
          ? await tx.runStep.findMany({
              where: { runId, tenantId },
              orderBy: { createdAt: 'asc' },
              select: {
                nodeId: true,
                kind: true,
                status: true,
                inputTokens: true,
                outputTokens: true,
                costUsd: true,
                latencyMs: true,
                errorMessage: true,
                output: true,
              },
            })
          : [];

        return {
          id: run.id,
          status: run.status as z.infer<typeof runViewSchema>['status'],
          agentVersionId: run.agentVersionId,
          approvalSeq: run.approvalSeq,
          inputTokens: run.inputTokens,
          outputTokens: run.outputTokens,
          costUsd: Number(run.costUsd),
          latencyMs: run.latencyMs,
          output: run.output,
          errorCode: run.errorCode,
          errorMessage: run.errorMessage,
          createdAt: run.createdAt.toISOString(),
          endedAt: run.endedAt?.toISOString() ?? null,
          steps: steps.map((step) => ({
            nodeId: step.nodeId,
            kind: step.kind,
            status: step.status,
            inputTokens: step.inputTokens,
            outputTokens: step.outputTokens,
            costUsd: Number(step.costUsd),
            latencyMs: step.latencyMs,
            errorMessage: step.errorMessage,
            output: step.output,
          })),
        };
      });
    },
  );
};
