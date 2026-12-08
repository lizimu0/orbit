import {
  createKnowledgeBaseInputSchema,
  knowledgeBaseSchema,
  paginationQuerySchema,
} from '@orbit/contracts';
import { withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, ConflictError, NotFoundError } from '../../lib/errors.js';
import {
  authenticate,
  requireScope,
  resolveApiKeyProject,
  skipIfApiKey,
} from '../../middleware/auth.js';
import { requireTenantId, resolveTenant } from '../../middleware/tenant.js';

/**
 * 知识库 CRUD。
 *
 * 为什么单独成模块（而不是塞进 documents 路由）：
 *   知识库是文档的**容器**，有自己的生命周期与配额语义。
 *   混在一起会让 routes/documents.ts 变成一个什么都管的大文件。
 *
 * 维度约束（ADR-013）：只能取平台支持的 1536 维。
 * 这里在创建时就校验，给出可操作提示——比等到入库阶段才失败好得多。
 */

const PLATFORM_EMBEDDING_DIMENSIONS = 1536;

const listQuerySchema = paginationQuerySchema.extend({
  projectId: z.string().min(1).optional(),
});

const kbParamSchema = z.object({ knowledgeBaseId: z.string().min(1) });

const listResponseSchema = z.object({
  items: z.array(knowledgeBaseSchema),
  nextCursor: z.string().nullable(),
  total: z.number().int(),
});

/** 嵌入模型 → 维度。只列出平台支持的（1536 维）。 */
const SUPPORTED_EMBEDDING_MODELS: Record<string, number> = {
  'openai:text-embedding-3-small': 1536,
  'openai:text-embedding-ada-002': 1536,
  'openai:text-embedding-3-large': 3072, // 需用 dimensions 参数降维
};

function resolveDimensions(model: string, requested?: number): number {
  const known = SUPPORTED_EMBEDDING_MODELS[model];
  const dims = requested ?? known ?? PLATFORM_EMBEDDING_DIMENSIONS;

  if (dims !== PLATFORM_EMBEDDING_DIMENSIONS) {
    throw new AppError(
      'UNSUPPORTED_EMBEDDING_DIMENSIONS',
      `平台仅支持 ${PLATFORM_EMBEDDING_DIMENSIONS} 维向量，当前请求 ${dims} 维（模型 ${model}）。` +
        `${known === dims ? '该模型需通过 dimensions 参数降维后再入库。' : ''}` +
        `建议改用 text-embedding-3-small（原生 ${PLATFORM_EMBEDDING_DIMENSIONS} 维）。`,
      422,
      { model, requestedDimensions: dims, supportedDimensions: PLATFORM_EMBEDDING_DIMENSIONS },
    );
  }
  return dims;
}

export const knowledgeBaseRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // -------------------------------------------------------------------------
  // 列表
  // -------------------------------------------------------------------------
  router.get(
    '/knowledge-bases',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant), requireScope('knowledge-bases:read')],
      schema: {
        tags: ['knowledge-bases'],
        summary: '知识库列表',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: listQuerySchema,
        response: { 200: listResponseSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { cursor, limit } = request.query;
      const projectId = resolveApiKeyProject(request, request.query.projectId);

      return withTenant(tenantId, async (tx) => {
        const where = { tenantId, ...(projectId ? { projectId } : {}) };

        const [total, rows] = await Promise.all([
          tx.knowledgeBase.count({ where }),
          tx.knowledgeBase.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit + 1,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              name: true,
              description: true,
              embeddingModel: true,
              dimensions: true,
              chunkSize: true,
              chunkOverlap: true,
              createdAt: true,
              _count: { select: { documents: true, chunks: true } },
            },
          }),
        ]);

        const page = rows.slice(0, limit);
        return {
          items: page.map((row) => ({
            id: row.id,
            name: row.name,
            description: row.description,
            embeddingModel: row.embeddingModel,
            dimensions: row.dimensions,
            chunkSize: row.chunkSize,
            chunkOverlap: row.chunkOverlap,
            documentCount: row._count.documents,
            chunkCount: row._count.chunks,
            createdAt: row.createdAt.toISOString(),
          })),
          nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
          total,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 创建
  // -------------------------------------------------------------------------
  router.post(
    '/knowledge-bases',
    {
      preHandler: [
        authenticate,
        skipIfApiKey(resolveTenant),
        requireScope('knowledge-bases:write'),
      ],
      schema: {
        tags: ['knowledge-bases'],
        summary: '创建知识库',
        description:
          `平台统一使用 ${PLATFORM_EMBEDDING_DIMENSIONS} 维向量（ADR-013）。` +
          '其他维度的模型需通过 dimensions 参数降维。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: createKnowledgeBaseInputSchema.extend({
          projectId: z.string().min(1, '必须指定项目'),
          dimensions: z.number().int().positive().optional(),
        }),
        response: { 201: knowledgeBaseSchema },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);
      const input = request.body;

      const dimensions = resolveDimensions(input.embeddingModel, input.dimensions);

      const created = await withTenant(tenantId, async (tx) => {
        // 项目必须属于当前租户，否则会跨租户挂载（RLS 会挡住，但显式检查更清晰）
        const project = await tx.project.findFirst({
          where: { id: input.projectId, tenantId },
          select: { id: true },
        });
        if (!project) throw new NotFoundError('项目不存在');

        const duplicate = await tx.knowledgeBase.findFirst({
          where: { projectId: input.projectId, name: input.name },
          select: { id: true },
        });
        if (duplicate) {
          throw new ConflictError(`该项目下已存在名为「${input.name}」的知识库`, {
            field: 'name',
          });
        }

        return tx.knowledgeBase.create({
          data: {
            tenantId,
            projectId: input.projectId,
            name: input.name,
            description: input.description ?? null,
            embeddingModel: input.embeddingModel,
            dimensions,
            chunkSize: input.chunkSize,
            chunkOverlap: input.chunkOverlap,
            chunkStrategy: input.chunkStrategy,
          },
          select: {
            id: true,
            name: true,
            description: true,
            embeddingModel: true,
            dimensions: true,
            chunkSize: true,
            chunkOverlap: true,
            createdAt: true,
          },
        });
      });

      return reply.status(201).send({
        id: created.id,
        name: created.name,
        description: created.description,
        embeddingModel: created.embeddingModel,
        dimensions: created.dimensions,
        chunkSize: created.chunkSize,
        chunkOverlap: created.chunkOverlap,
        documentCount: 0,
        createdAt: created.createdAt.toISOString(),
      });
    },
  );

  // -------------------------------------------------------------------------
  // 详情
  // -------------------------------------------------------------------------
  router.get(
    '/knowledge-bases/:knowledgeBaseId',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant), requireScope('knowledge-bases:read')],
      schema: {
        tags: ['knowledge-bases'],
        summary: '知识库详情',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: kbParamSchema,
        response: { 200: knowledgeBaseSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const projectId = resolveApiKeyProject(request);

      return withTenant(tenantId, async (tx) => {
        const row = await tx.knowledgeBase.findFirst({
          where: {
            id: request.params.knowledgeBaseId,
            tenantId,
            ...(projectId ? { projectId } : {}),
          },
          select: {
            id: true,
            name: true,
            description: true,
            embeddingModel: true,
            dimensions: true,
            chunkSize: true,
            chunkOverlap: true,
            createdAt: true,
            _count: { select: { documents: true, chunks: true } },
          },
        });
        if (!row) throw new NotFoundError('知识库不存在');

        return {
          id: row.id,
          name: row.name,
          description: row.description,
          embeddingModel: row.embeddingModel,
          dimensions: row.dimensions,
          chunkSize: row.chunkSize,
          chunkOverlap: row.chunkOverlap,
          documentCount: row._count.documents,
          chunkCount: row._count.chunks,
          createdAt: row.createdAt.toISOString(),
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 删除
  // -------------------------------------------------------------------------
  router.delete(
    '/knowledge-bases/:knowledgeBaseId',
    {
      /**
       * API Key 也允许删除（SDK 的 `knowledgeBases.delete()` 走这条）。
       *
       * 删除是破坏性操作，所以单独用 `knowledge-bases:write` scope ——
       * 只有 read 的 Key 无法删除。
       */
      preHandler: [
        authenticate,
        skipIfApiKey(resolveTenant),
        requireScope('knowledge-bases:write'),
      ],
      schema: {
        tags: ['knowledge-bases'],
        summary: '删除知识库',
        description: '级联删除其下所有文档与 chunk。对象存储文件由清理任务回收。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: kbParamSchema,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);

      await withTenant(tenantId, async (tx) => {
        const found = await tx.knowledgeBase.findFirst({
          where: { id: request.params.knowledgeBaseId, tenantId },
          select: { id: true },
        });
        if (!found) throw new NotFoundError('知识库不存在');
        await tx.knowledgeBase.delete({ where: { id: found.id } });
      });

      return reply.status(204).send(null);
    },
  );
};
