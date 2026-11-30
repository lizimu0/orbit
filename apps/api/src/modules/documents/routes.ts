import { documentSchema, listDocumentsQuerySchema } from '@orbit/contracts';
import { withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { assertResourceQuota } from '../../lib/quota.js';
import { holdQuota } from '../../lib/quota-hold.js';
import { MAX_UPLOAD_BYTES } from '../../lib/storage.js';
import {
  authenticate,
  requireScope,
  resolveApiKeyProject,
  skipIfApiKey,
} from '../../middleware/auth.js';
import { requireTenantId, requireTenantWrite, resolveTenant } from '../../middleware/tenant.js';
import { deleteDocument, uploadDocument } from './service.js';

const kbParamSchema = z.object({ knowledgeBaseId: z.string().min(1) });
const docParamSchema = z.object({ documentId: z.string().min(1) });

export const uploadResponseSchema = z.object({
  documentId: z.string(),
  /** true 表示内容重复（同 KB 内 checksum 相同），未重新入库 */
  deduplicated: z.boolean(),
  status: z.enum(['PENDING', 'PROCESSING', 'READY', 'FAILED']),
});

export const documentRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // -------------------------------------------------------------------------
  // 上传
  // -------------------------------------------------------------------------
  router.post(
    '/knowledge-bases/:knowledgeBaseId/documents',
    {
      preHandler: [
        authenticate,
        skipIfApiKey(resolveTenant),
        skipIfApiKey(requireTenantWrite),
        requireScope('documents:write'),
      ],
      schema: {
        tags: ['documents'],
        summary: '上传文档到知识库',
        description:
          'multipart/form-data，字段名 `file`。单文件 ≤ 50MB。\n\n' +
          '同知识库内相同内容（sha256）会去重：返回已有 documentId 且 `deduplicated: true`，不会重复入库。\n\n' +
          '入库是异步的：接口返回 202 + PENDING，实际解析/切分/嵌入由 worker 完成。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: kbParamSchema,
        response: { 202: uploadResponseSchema, 200: uploadResponseSchema },
      },
      config: { rateLimit: { max: 60, timeWindow: '1 hour' } },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);
      const projectId = resolveApiKeyProject(request);

      let part: Awaited<ReturnType<typeof request.file>>;
      try {
        part = await request.file();
      } catch (error) {
        throw new AppError(
          'VALIDATION_FAILED',
          `文件解析失败：${error instanceof Error ? error.message : String(error)}`,
          422,
        );
      }

      if (!part) {
        throw new AppError('VALIDATION_FAILED', '缺少上传文件（字段名应为 file）', 422);
      }

      let body: Buffer;
      try {
        // toBuffer 会尊重 multipart 的 fileSize 限制；超限时抛错
        body = await part.toBuffer();
      } catch (error) {
        throw new AppError(
          'PAYLOAD_TOO_LARGE',
          `文件读取失败（可能超过 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB 上限）：${
            error instanceof Error ? error.message : String(error)
          }`,
          413,
        );
      }

      /**
       * ⚠️ 知识库容量校验（P0-3）。
       *
       * `Plan.limits.kbBytes` 早就配好了（FREE 50 MB / PRO 5 GB），
       * 但此前**没有任何代码执行它** —— 免费版可以无限上传。
       * 上限只写在文档里，实际不生效，比没有上限更误导。
       *
       * 用 body.byteLength 预检：文件已经读进内存了，不需要再查存储。
       */
      await assertResourceQuota(tenantId, 'kbBytes', body.byteLength);

      /**
       * ⚠️ **入库也要计入 token 额度（第十四轮）。**
       *
       *   早期这里只查 `kbBytes`（存储容量）。但入库流程会对全文做
       *   **embedding** —— 那是真实的模型调用，按 token 计费、也占套餐额度。
       *
       *   后果：对话已经被 402 拦住（token 用完），上传仍能继续调用嵌入接口。
       *   用户可以通过"上传文档"无限消耗平台的 embedding 成本。
       *
       *   估算口径：中文约 1 token / 1.5 字节、英文约 1 token / 4 字节，
       *   取保守值 **2 字节/token**（宁可高估，避免额度被绕过）。
       *   这是**预检**：真实消耗在 worker 里按实际 token 记账。
       */
      const estimatedEmbeddingTokens = Math.ceil(body.byteLength / 2);
      const hold = await holdQuota(tenantId, estimatedEmbeddingTokens);
      let handedOff = false;
      try {
        const result = await uploadDocument({
          tenantId,
          ...(projectId ? { projectId } : {}),
          knowledgeBaseId: request.params.knowledgeBaseId,
          fileName: part.filename ?? 'unnamed',
          mimeType: part.mimetype ?? 'application/octet-stream',
          body,
          ...(hold.tokens > 0 ? { quotaHoldTokens: hold.tokens, quotaHoldKey: hold.key } : {}),
        });
        handedOff = !result.deduplicated && hold.tokens > 0;

        // 去重命中返回 200（不是新建），否则 202（已受理，待异步处理）
        return reply.status(result.deduplicated ? 200 : 202).send({
          documentId: result.documentId,
          deduplicated: result.deduplicated,
          status: result.status as 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED',
        });
      } finally {
        if (!handedOff) await hold.release();
      }
    },
  );

  // -------------------------------------------------------------------------
  // 列表
  // -------------------------------------------------------------------------
  router.get(
    '/knowledge-bases/:knowledgeBaseId/documents',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant), requireScope('documents:read')],
      schema: {
        tags: ['documents'],
        summary: '知识库下的文档列表',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: kbParamSchema,
        querystring: listDocumentsQuerySchema,
        response: {
          200: z.object({
            items: z.array(documentSchema),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const { knowledgeBaseId } = request.params;
      const { cursor, limit, status } = request.query;
      const projectId = resolveApiKeyProject(request);

      return withTenant(tenantId, async (tx) => {
        const where = {
          tenantId,
          knowledgeBaseId,
          ...(projectId ? { projectId } : {}),
          ...(status ? { status } : {}),
        };

        const [total, rows] = await Promise.all([
          tx.document.count({ where }),
          tx.document.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              name: true,
              mimeType: true,
              sizeBytes: true,
              status: true,
              errorMessage: true,
              pageCount: true,
              tokenCount: true,
              indexedAt: true,
              createdAt: true,
            },
          }),
        ]);

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => ({
            id: row.id,
            name: row.name,
            mimeType: row.mimeType,
            sizeBytes: row.sizeBytes !== null ? Number(row.sizeBytes) : null,
            status: row.status as 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED',
            errorMessage: row.errorMessage,
            pageCount: row.pageCount,
            tokenCount: row.tokenCount,
            indexedAt: row.indexedAt?.toISOString() ?? null,
            createdAt: row.createdAt.toISOString(),
          })),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 删除
  // -------------------------------------------------------------------------
  router.delete(
    '/documents/:documentId',
    {
      preHandler: [
        authenticate,
        skipIfApiKey(resolveTenant),
        skipIfApiKey(requireTenantWrite),
        requireScope('documents:write'),
      ],
      schema: {
        tags: ['documents'],
        summary: '删除文档',
        description: '级联删除 chunk 与对象存储文件。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: docParamSchema,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);
      const projectId = resolveApiKeyProject(request);
      await deleteDocument({
        tenantId,
        documentId: request.params.documentId,
        ...(projectId ? { projectId } : {}),
      });
      return reply.status(204).send(null);
    },
  );
};
