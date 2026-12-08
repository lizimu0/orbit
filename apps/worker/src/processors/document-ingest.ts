import { PLATFORM_EMBEDDING_DIMENSIONS, QUEUE_NAMES, storageOptionsFromEnv } from '@orbit/config';
import {
  broadcastEvent,
  EMPTY_PENDING_DELIVERIES,
  type PendingDeliveryIds,
  Prisma,
  prisma,
  recordUsage,
  withTenant,
} from '@orbit/db';
import { createGateway, type LlmGateway, type ProviderKind } from '@orbit/llm';
import { createStorage, type ObjectStorage } from '@orbit/storage';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';
import { getQueue } from '../queues.js';
import { assertEmbeddingDimensions, prepareChunks } from './ingest-pipeline.js';

/**
 * 文档入库流水线。
 *
 * 完整链路：
 *   下载对象 → 按 mimeType 解析 → 清洗 → 切分 → 批量嵌入 → 写 chunks → 更新状态 → 计费
 *
 * ── 实现范围（第十四轮修正）──
 *
 *   早期这里写「当前实现完成到「切分」，嵌入与解析留有明确 TODO」——
 *   但**函数体早就在做嵌入与解析了**，那句话是历史残留。
 *   留着它会误导后来者以为"还要自己接嵌入"，从而重复实现甚至覆盖正确逻辑。
 *
 *   实际能力：
 *     · 解析：Markdown / 纯文本 / PDF（DOCX 明确抛错，见 parsers.ts）
 *     · 嵌入：调用网关批量嵌入，缺凭据时**明确失败**
 *     · 计费：嵌入 token 按 EMBEDDING_TOKENS 写入 usage_events
 *
 *   有意让它在缺少上游配置时**明确失败**（document.status=FAILED + 可读原因），
 *   而不是静默产出空索引——后者会让用户以为入库成功，实际检索永远为空。
 *
 * 幂等性：已提交 READY 的任务可安全重投。重试时在同一事务内替换 chunks。
 */

export interface DocumentIngestJob {
  documentId: string;
  tenantId: string;
  /** API 入队前占住的 token 预扣，任务结束时释放。 */
  quotaHoldTokens?: number;
  /**
   * 预扣所在的 Redis 键（入队时算好的账期）。
   * ⚠️ 释放时必须用它，不要按任务结束时间重算 —— 跨月会释放到错误的键。
   */
  quotaHoldKey?: string;
}

const EMBED_BATCH_SIZE = 64;
/**
 * chunks 入库的批量大小。每行约 5 个参数 + ~15KB 向量字面量，
 * 200 行 ≈ 3MB SQL / 1000 参数，远低于 PG 的参数上限（65535）与单语句大小限制。
 */
const CHUNK_INSERT_BATCH = 200;
const MAX_PARSE_BYTES = 50 * 1024 * 1024;

/**
 * 平台统一的向量维度。
 *
 * 必须与以下三处保持一致（改一处就要全改，否则运行时会炸）：
 *   1. packages/db/prisma/schema.prisma 的 `vector(1536)`
 *   2. packages/db/prisma/sql/06_embedding_dimension_guard.sql 的 `app.embedding_dimensions()`
 *   3. packages/db/prisma/sql/06 里的 knowledge_bases CHECK 约束
 *
 * 为什么写死（ADR-013）：pgvector 的 HNSW 索引要求维度固定，
 * 无维度列无法建索引，检索会退化为全表扫描。
 * 不同维度的模型通过 `dimensions` 参数降维到 1536 再入库。
 */

let gateway: LlmGateway | null = null;
let storage: ObjectStorage | null = null;

/**
 * 对象存储单例。与 apps/api/src/lib/storage.ts 共用同一份目录解析 ——
 * 两边驱动/目录不一致会导致「API 写进去、worker 读不到」，这是常见部署事故。
 *
 * ⚠️ 早期两边各自写 `join(process.cwd(), '.data', 'storage')`，表达式一字不差，
 *   但 `pnpm dev` 下 cwd 是 `apps/worker`，于是永远读不到 API 写进 `apps/api` 的文件。
 *   现在由 `resolveStorageDir()` 锚定到仓库根，与 cwd 无关。
 *   构造参数统一来自 `storageOptionsFromEnv()`（@orbit/config），与 api 同一份。
 */
export function getStorage(): ObjectStorage {
  storage ??= createStorage(storageOptionsFromEnv());
  return storage;
}

/** 测试注入用 */
export function __setStorageForTests(next: ObjectStorage | null): void {
  storage = next;
}

function getGateway(): LlmGateway {
  gateway ??= createGateway();
  return gateway;
}

function enqueueDelivery(tenantId: string, deliveryId: string): Promise<Job> {
  return getQueue(QUEUE_NAMES.WEBHOOK_DELIVER).add(
    'deliver',
    { deliveryId, tenantId },
    { jobId: `wh_${deliveryId}` },
  );
}

export async function documentIngestProcessor(job: Job<DocumentIngestJob>): Promise<void> {
  const { documentId, tenantId } = job.data;
  const log = logger.child({ jobId: job.id, documentId, tenantId });

  log.info('document-ingest 开始');

  /**
   * 事务提交后的待投递容器与外层日志字段。
   *
   * 必须在 try 外声明：投递发生在 try 之外（见下），
   * 这样"通知入队失败"就不会被主 catch 当成"文档处理失败"
   * 而把已 READY 的文档改成 FAILED（P1-8）。
   *
   * 用 `PendingDeliveryIds` 而不是 `string[]`：它只能消费、不能读 id，
   * 所以"拿到却忘了入队"在编译期就过不去（见 db 包的类型注释）。
   */
  let pending: PendingDeliveryIds = EMPTY_PENDING_DELIVERIES;
  let chunkCountForLog = 0;
  let totalTokensForLog = 0;

  // BullMQ 可能在提交 READY 后、确认任务前重投。只认领仍需处理的文档，避免再次付费嵌入。
  const document = await withTenant(tenantId, async (tx) => {
    const claimed = await tx.document.updateMany({
      where: { id: documentId, tenantId, status: { in: ['PENDING', 'PROCESSING', 'FAILED'] } },
      data: { status: 'PROCESSING', errorMessage: null },
    });
    if (claimed.count === 0) return null;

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
            // 计费需要：嵌入模型的标识用于查价，projectId 用于把成本归到项目下
            embeddingModel: true,
            projectId: true,
          },
        },
      },
    });
  });

  if (!document) {
    // 上一次执行可能在 READY 提交之后、Redis 入队之前中断。用原投递 ID 补投，保留接收方幂等键。
    const outstanding = await withTenant(tenantId, (tx) =>
      tx.webhookDelivery.findMany({
        where: {
          tenantId,
          event: 'document.indexed',
          status: 'PENDING',
          attempts: 0,
          payload: { path: ['idempotencyKey'], equals: `document:${documentId}:indexed` },
        },
        select: { id: true },
      }),
    );
    await Promise.all(outstanding.map(({ id }) => enqueueDelivery(tenantId, id)));
    log.info({ deliveries: outstanding.length }, '没有需要入库的文档，已检查待投递事件');
    return;
  }

  if (document.sizeBytes !== null && document.sizeBytes > BigInt(MAX_PARSE_BYTES)) {
    await markFailed(tenantId, documentId, `文件超过 ${MAX_PARSE_BYTES / 1024 / 1024}MB 上限`);
    return;
  }

  try {
    // 2) 取原文并解析
    if (!document.storageKey) {
      throw new Error('文档缺少 storageKey，无法读取原文');
    }
    const body = await getStorage().get(document.storageKey);
    if (!body) {
      throw new Error(
        `对象存储中找不到文件（key=${document.storageKey}）。` +
          '可能已被清理，或 API 与 worker 的存储驱动配置不一致。',
      );
    }

    // 解析 → 清洗 → 切分（纯逻辑，见 ingest-pipeline.ts）
    const prepared = await prepareChunks(body, {
      knowledgeBase: document.knowledgeBase,
      fileName: document.name,
      mimeType: document.mimeType,
    });
    const chunks = prepared.chunks;
    log.info(
      { parser: prepared.parser, chunkCount: chunks.length, tokens: prepared.totalTokens },
      '解析与切分完成',
    );

    // 4) 批量嵌入
    const embeddings: number[][] = [];
    let embeddingTokens = 0;
    /**
     * 实际调用成功返回的模型名（来自网关，不是知识库声明）。
     *
     * ⚠️ 计费必须用它，不能用 `knowledgeBase.embeddingModel`。
     *
     *   `embeddingModel` 是**建库时声明的**模型（形如 `openai:text-embedding-3-small`），
     *   而实际调用走的是网关路由里配置的模型（如 `Qwen/Qwen3-Embedding-4B`）。
     *   两者可能不一致 —— 换了供应商、改了 EMBEDDING_MODEL、或建库时填的是占位值。
     *
     *   用声明值计费会按**错误的价目**核算：可能是 0（价格表里没有那个模型名），
     *   也可能比实际便宜/贵几倍。实测：知识库声明 openai 的模型，
     *   实际调 SiliconFlow 的模型，账单按 openai 的价格算。
     */
    let actualEmbeddingModel: string | null = null;
    let actualEmbeddingProvider: ProviderKind | null = null;
    for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(i, i + EMBED_BATCH_SIZE);
      const result = await getGateway().embed(
        'embed',
        batch.map((chunk) => chunk.content),
        // 显式要求 1536 维：平台向量列固定 vector(1536)（ADR-013）。
        { dimensions: PLATFORM_EMBEDDING_DIMENSIONS },
      );
      if (result.embeddings.length !== batch.length) {
        throw new Error(
          `嵌入数量不匹配：第 ${i / EMBED_BATCH_SIZE + 1} 批期望 ${batch.length} 个，收到 ${result.embeddings.length} 个`,
        );
      }
      // 在请求下一批之前校验每条向量，避免拖到写库才发现某条向量无效。
      assertEmbeddingDimensions({
        vectors: result.embeddings,
        knowledgeBaseDimensions: document.knowledgeBase.dimensions,
        platformDimensions: PLATFORM_EMBEDDING_DIMENSIONS,
        fileName: `${document.name}（第 ${i / EMBED_BATCH_SIZE + 1} 批）`,
      });
      // 不同模型即使都返回 1536 维也可能使用不同的向量空间，混在一份索引里会破坏相似度排序。
      if (
        actualEmbeddingModel !== null &&
        (actualEmbeddingModel !== result.model || actualEmbeddingProvider !== result.provider)
      ) {
        throw new Error(
          `嵌入模型在批次间发生变化（${actualEmbeddingProvider}:${actualEmbeddingModel} → ${result.provider}:${result.model}），请使用固定的嵌入路由重新入库。`,
        );
      }
      actualEmbeddingModel = result.model;
      actualEmbeddingProvider = result.provider;
      embeddings.push(...result.embeddings);
      // 累积嵌入用量：必须按批次累加，只记最后一批会漏掉绝大部分成本
      embeddingTokens += result.usage.inputTokens;
      log.debug({ batch: i / EMBED_BATCH_SIZE, size: batch.length }, '嵌入批次完成');
    }

    // 5) 事务内替换 chunks（先删后写 = 幂等）
    const totalTokens = chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);
    chunkCountForLog = chunks.length;
    totalTokensForLog = totalTokens;

    const innerPending = await withTenant<PendingDeliveryIds>(
      tenantId,
      async (tx) => {
        // 先更新文档以持有行锁。已提交的索引不会被重叠的旧任务覆盖，写 chunk 失败也会回滚状态。
        const committed = await tx.document.updateMany({
          where: { id: documentId, tenantId, status: { in: ['PROCESSING', 'FAILED'] } },
          data: {
            status: 'READY',
            indexedAt: new Date(),
            tokenCount: totalTokens,
            pageCount: prepared.pageCount,
            metadata: prepared.documentMetadata as never,
            errorMessage: null,
          },
        });
        if (committed.count === 0) return EMPTY_PENDING_DELIVERIES;

        await tx.documentChunk.deleteMany({ where: { documentId, tenantId } });

        // 注意：embedding 是 Unsupported("vector") 列，Prisma Client 无法直接写，
        // 必须用原生 SQL。
        //
        // 逐条 INSERT 每条一次网络往返，万级 chunk 会非常慢（文档 §4.2 的已知缺陷），
        // 改成「VALUES 批量 + 单语句」，每批 CHUNK_INSERT_BATCH 行。
        // tenant/project/kb 仍从 documents 行现取（与原来一致），
        // 不依赖 job 载荷里的 id，防止载荷被篡改后写错归属。
        for (let start = 0; start < chunks.length; start += CHUNK_INSERT_BATCH) {
          const end = Math.min(start + CHUNK_INSERT_BATCH, chunks.length);
          const rows: Prisma.Sql[] = [];
          for (let i = start; i < end; i++) {
            const chunk = chunks[i];
            const vector = embeddings[i];
            if (!chunk || !vector) throw new Error(`文档第 ${i + 1} 个片段缺少向量`);
            rows.push(
              Prisma.sql`(${chunk.ordinal}::int, ${chunk.content}, ${chunk.tokenCount}::int, ${JSON.stringify(chunk.metadata)}::jsonb, ${`[${vector.join(',')}]`}::vector)`,
            );
          }
          await tx.$executeRaw`
            INSERT INTO document_chunks
              (id, tenant_id, project_id, knowledge_base_id, document_id, ordinal,
               content, token_count, metadata, content_hash, embedding, created_at)
            SELECT
              gen_random_uuid()::text,
              d.tenant_id, d.project_id, d.knowledge_base_id, d.id,
              v.ordinal, v.content, v.token_count, v.metadata,
              md5(v.content), v.embedding, now()
            FROM documents d
            CROSS JOIN (VALUES ${Prisma.join(rows)})
              AS v(ordinal, content, token_count, metadata, embedding)
            WHERE d.id = ${documentId} AND d.tenant_id = ${tenantId}
          `;
        }

        // 嵌入成本：此前完全没有记录（白丢成本）。
        // 与 chunks 写入同事务：chunks 成功但计费没写 = 成本永久丢失。
        if (embeddingTokens > 0 && actualEmbeddingProvider !== null) {
          await recordUsage(tx, {
            tenantId,
            projectId: document.knowledgeBase.projectId,
            kind: 'EMBEDDING_TOKENS',
            quantity: embeddingTokens,
            // 用**实际调用的模型**计费，不是知识库声明的模型（见上方说明）。
            // 网关没回模型名时回落到声明值，至少比完全不记好。
            model: actualEmbeddingModel ?? document.knowledgeBase.embeddingModel,
            // openai-embed 是专用连接名，数据库中它沿用 OPENAI 价目。其余路由按各自的价格枚举查找。
            provider:
              actualEmbeddingProvider === 'openai-embed'
                ? 'openai'
                : actualEmbeddingProvider.replaceAll('-', '_'),
            idempotencyKey: `document:${documentId}:embedding`,
          });
        }

        // 在**同一个事务内**创建投递记录：
        // 业务成功但事件没写成 = 事件永久丢失；拆成两步中间崩溃同样会丢。
        const broadcast = await broadcastEvent(tx, tenantId, {
          event: 'document.indexed',
          occurredAt: new Date().toISOString(),
          idempotencyKey: `document:${documentId}:indexed`,
          data: {
            documentId,
            knowledgeBaseId: document.knowledgeBase.id,
            name: document.name,
            chunkCount: chunks.length,
            tokenCount: totalTokens,
            pageCount: prepared.pageCount,
            parser: prepared.parser,
          },
        });

        return broadcast.pending;
      },
      { timeoutMs: 300_000 },
    );

    // 事务已提交：把待投递容器交给 try 之外的代码
    pending = innerPending;

    // ⚠️ 入队必须在事务**提交之后**：
    // 在事务内入队会导致「事务回滚了但任务已发出」→ 投递一个不存在的事件。
    //
    // ⚠️⚠️ **但入队失败不能再触发 markFailed（P1-8）。**
    //
    //   早期这段在同一个 try 里：Redis 短暂抖动 → 抛错 → 外层 catch
    //   把**已经成功索引（READY）的文档改成 FAILED**，
    //   而且 BullMQ 重试会让整篇文档重新走一遍付费 embedding。
    //
    //   文档本身是成功的 —— 失败只是"通知没发出去"。
    //   正确处理：记录并告警，不回滚文档状态，也不重试整个入库任务。
  } catch (error) {
    // 只有真正影响文档可用性的错误才标记 FAILED
    const message = error instanceof Error ? error.message : String(error);
    log.error({ err: message }, 'document-ingest 失败');
    await markFailed(tenantId, documentId, message);
    // 重新抛出让 BullMQ 走重试；三次都失败后进入失败集合，控制台可手工重试
    throw error;
  }

  // 到这里的文档已经是 READY：后续通知失败不影响它
  const indexedEnqueue = await pending.enqueueAll((deliveryId) =>
    enqueueDelivery(tenantId, deliveryId),
  );
  for (const item of indexedEnqueue.failed) {
    log.warn(
      {
        deliveryId: item.deliveryId,
        err: item.error instanceof Error ? item.error.message : String(item.error),
      },
      'document.indexed 投递入队失败（文档已 READY，不影响其可用性）',
    );
  }
  if (indexedEnqueue.enqueued > 0) {
    log.info({ deliveries: indexedEnqueue.enqueued }, 'document.indexed 事件已入队投递');
  }

  log.info(
    { chunkCount: chunkCountForLog, totalTokens: totalTokensForLog },
    'document-ingest 完成',
  );
}

async function markFailed(tenantId: string, documentId: string, message: string): Promise<void> {
  const pending = await withTenant<PendingDeliveryIds>(tenantId, async (tx) => {
    const [updated] = await tx.document.updateManyAndReturn({
      where: { id: documentId, tenantId, status: 'PROCESSING' },
      data: { status: 'FAILED', errorMessage: message.slice(0, 1000) },
      select: { name: true, knowledgeBaseId: true },
    });
    if (!updated) return EMPTY_PENDING_DELIVERIES;

    return (
      await broadcastEvent(tx, tenantId, {
        event: 'document.failed',
        occurredAt: new Date().toISOString(),
        idempotencyKey: `document:${documentId}:failed`,
        data: {
          documentId,
          knowledgeBaseId: updated.knowledgeBaseId,
          name: updated.name,
          // 失败原因对外可见：接收方据此决定是否重试或告警
          error: message.slice(0, 500),
        },
      })
    ).pending;
  }).catch((error: unknown) => {
    logger.error({ err: error, documentId }, '标记文档失败状态时出错');
    return EMPTY_PENDING_DELIVERIES;
  });

  // 失败事件同样要在提交后入队；这里即便文件已失败，通知也要发出去
  const failedEnqueue = await pending.enqueueAll((deliveryId) =>
    enqueueDelivery(tenantId, deliveryId),
  );
  for (const item of failedEnqueue.failed) {
    logger.warn(
      {
        err: item.error instanceof Error ? item.error.message : String(item.error),
        deliveryId: item.deliveryId,
      },
      '失败事件入队失败，投递记录会留在 PENDING',
    );
  }
}

/** 供其它模块复用的健康检查：确认 worker 能连上库 */
export async function assertDbReachable(): Promise<void> {
  await prisma.$queryRaw`SELECT 1`;
}
