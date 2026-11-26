import { prisma, withTenant } from '@orbit/db';
import { createGateway, type LlmGateway } from '@orbit/llm';
import { chunkDocument, normalizeText } from '@orbit/rag';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';

/**
 * 文档入库流水线。
 *
 * 完整链路：
 *   下载对象 → 按 mimeType 解析 → 清洗 → 切分 → 批量嵌入 → 写 chunks → 更新状态 → 计费
 *
 * 当前实现完成到「切分」，嵌入与解析留有明确 TODO。
 * 有意让它在缺少上游配置时**明确失败**（document.status=FAILED + 可读原因），
 * 而不是静默产出空索引——后者会让用户以为入库成功，实际检索永远为空。
 *
 * 幂等性：重复执行先删旧 chunk 再写，保证「重新处理」不会产生重复数据。
 */

export interface DocumentIngestJob {
  documentId: string;
  tenantId: string;
}

const EMBED_BATCH_SIZE = 64;
const MAX_PARSE_BYTES = 50 * 1024 * 1024;

let gateway: LlmGateway | null = null;

function getGateway(): LlmGateway {
  gateway ??= createGateway();
  return gateway;
}

/**
 * 从对象存储取原文。
 * TODO(M1-1): 接 S3（@aws-sdk/client-s3），key 见 documents.storage_key。
 */
async function fetchSourceText(_storageKey: string): Promise<string> {
  throw new Error(
    '尚未接入对象存储：请在 M1-1 中实现 fetchSourceText()（S3 GetObject + 按 mimeType 解析）',
  );
}

export async function documentIngestProcessor(job: Job<DocumentIngestJob>): Promise<void> {
  const { documentId, tenantId } = job.data;
  const log = logger.child({ jobId: job.id, documentId, tenantId });

  log.info('document-ingest 开始');

  // 1) 标记处理中（放在 withTenant 里，RLS 才会放行）
  const document = await withTenant(tenantId, async (tx) => {
    await tx.document.update({
      where: { id: documentId },
      data: { status: 'PROCESSING', errorMessage: null },
    });
    return tx.document.findFirst({
      where: { id: documentId, tenantId },
      select: {
        id: true,
        name: true,
        storageKey: true,
        mimeType: true,
        sizeBytes: true,
        knowledgeBase: {
          select: {
            id: true,
            chunkSize: true,
            chunkOverlap: true,
            chunkStrategy: true,
            dimensions: true,
          },
        },
      },
    });
  });

  if (!document) {
    log.warn('文档不存在或不属于该租户，跳过');
    return;
  }

  if (document.sizeBytes !== null && document.sizeBytes > BigInt(MAX_PARSE_BYTES)) {
    await markFailed(tenantId, documentId, `文件超过 ${MAX_PARSE_BYTES / 1024 / 1024}MB 上限`);
    return;
  }

  try {
    // 2) 取原文
    if (!document.storageKey) {
      throw new Error('文档缺少 storageKey，无法读取原文');
    }
    const rawText = await fetchSourceText(document.storageKey);

    // 3) 清洗 + 切分
    const cleaned = normalizeText(rawText);
    const strategy = (document.knowledgeBase.chunkStrategy ?? 'recursive') as
      | 'recursive'
      | 'semantic'
      | 'markdown'
      | 'fixed';

    const chunks = chunkDocument(cleaned, {
      chunkSize: document.knowledgeBase.chunkSize,
      chunkOverlap: document.knowledgeBase.chunkOverlap,
      strategy,
    });

    if (chunks.length === 0) {
      throw new Error('解析结果为空：可能是扫描件（需 OCR）或文件已损坏');
    }

    log.info({ chunkCount: chunks.length }, '切分完成');

    // 4) 批量嵌入
    // TODO(M1-2): 下面是「有凭据时可直接跑通」的写法，缺凭据会抛错并被外层捕获成 FAILED。
    const embeddings: number[][] = [];
    for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(i, i + EMBED_BATCH_SIZE);
      const result = await getGateway().embed(
        'embed',
        batch.map((chunk) => chunk.content),
      );
      embeddings.push(...result.embeddings);
      log.debug({ batch: i / EMBED_BATCH_SIZE, size: batch.length }, '嵌入批次完成');
    }

    if (embeddings.length !== chunks.length) {
      throw new Error(`嵌入数量不匹配：chunks=${chunks.length}, embeddings=${embeddings.length}`);
    }

    const expectedDims = document.knowledgeBase.dimensions;
    const actualDims = embeddings[0]?.length ?? 0;
    if (expectedDims !== actualDims) {
      throw new Error(
        `向量维度不匹配：知识库配置 ${expectedDims} 维，模型返回 ${actualDims} 维。请新建知识库或调整 embedding 模型。`,
      );
    }

    // 5) 事务内替换 chunks（先删后写 = 幂等）
    const totalTokens = chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);

    await withTenant(
      tenantId,
      async (tx) => {
        await tx.documentChunk.deleteMany({ where: { documentId, tenantId } });

        // 注意：embedding 是 Unsupported("vector") 列，Prisma Client 无法直接写，
        // 必须用原生 SQL。TODO(M1-2): 换成单条 INSERT ... VALUES (...),(...) 的批量写法，
        // 现在是逐条插入，只适合千级 chunk；万级以上要改。
        for (const [index, chunk] of chunks.entries()) {
          const vector = embeddings[index];
          if (!vector) continue;
          const literal = `[${vector.join(',')}]`;
          await tx.$executeRaw`
            INSERT INTO document_chunks
              (id, tenant_id, project_id, knowledge_base_id, document_id, ordinal,
               content, token_count, metadata, content_hash, embedding, created_at)
            SELECT
              gen_random_uuid()::text,
              d.tenant_id, d.project_id, d.knowledge_base_id, d.id,
              ${chunk.ordinal},
              ${chunk.content},
              ${chunk.tokenCount},
              ${JSON.stringify(chunk.metadata)}::jsonb,
              md5(${chunk.content}),
              ${literal}::vector,
              now()
            FROM documents d
            WHERE d.id = ${documentId}
          `;
        }

        await tx.document.update({
          where: { id: documentId },
          data: {
            status: 'READY',
            indexedAt: new Date(),
            tokenCount: totalTokens,
            pageCount: null,
            errorMessage: null,
          },
        });
      },
      { timeoutMs: 300_000 },
    );

    log.info({ chunkCount: chunks.length, totalTokens }, 'document-ingest 完成');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error({ err: message }, 'document-ingest 失败');
    await markFailed(tenantId, documentId, message);
    // 重新抛出让 BullMQ 走重试；三次都失败后进入失败集合，控制台可手工重试
    throw error;
  }
}

async function markFailed(tenantId: string, documentId: string, message: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.document.update({
      where: { id: documentId },
      data: { status: 'FAILED', errorMessage: message.slice(0, 1000) },
    });
  }).catch((error: unknown) => {
    logger.error({ err: error, documentId }, '标记文档失败状态时出错');
  });
}

/** 供其它模块复用的健康检查：确认 worker 能连上库 */
export async function assertDbReachable(): Promise<void> {
  await prisma.$queryRaw`SELECT 1`;
}
