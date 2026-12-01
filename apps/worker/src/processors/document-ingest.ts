import {
  getEnv,
  PLATFORM_EMBEDDING_DIMENSIONS,
  QUEUE_NAMES,
  resolveStorageDir,
} from '@orbit/config';
import {
  broadcastEvent,
  EMPTY_PENDING_DELIVERIES,
  type PendingDeliveryIds,
  Prisma,
  prisma,
  recordUsage,
  withTenant,
} from '@orbit/db';
import { createGateway, type LlmGateway } from '@orbit/llm';
import { createStorage, type ObjectStorage } from '@orbit/storage';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';
import { getQueue } from '../queues.js';
import { prepareChunks } from './ingest-pipeline.js';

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
 * 幂等性：重复执行先删旧 chunk 再写，保证「重新处理」不会产生重复数据。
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
 */
export function getStorage(): ObjectStorage {
  if (storage) return storage;
  const env = getEnv();
  storage = createStorage({
    driver: process.env.STORAGE_DRIVER,
    isTest: process.env.NODE_ENV === 'test',
    localDir: resolveStorageDir(),
    s3: {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
    },
  });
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
            // 计费需要：嵌入模型的标识用于查价，projectId 用于把成本归到项目下
            embeddingModel: true,
            projectId: true,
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
    // TODO(M1-2): 下面是「有凭据时可直接跑通」的写法，缺凭据会抛错并被外层捕获成 FAILED。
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
    for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(i, i + EMBED_BATCH_SIZE);
      const result = await getGateway().embed(
        'embed',
        batch.map((chunk) => chunk.content),
        // 显式要求 1536 维：平台向量列固定 vector(1536)（ADR-013）。
        // 支持降维的模型会按此返回；不支持的模型会忽略该参数，
        // 由下方的两层校验拦住并给出清晰错误。
        { dimensions: PLATFORM_EMBEDDING_DIMENSIONS },
      );
      embeddings.push(...result.embeddings);
      // 累积嵌入用量：必须按批次累加，只记最后一批会漏掉绝大部分成本
      embeddingTokens += result.usage.inputTokens;
      // 记录实际模型（各批次相同，取最后一次即可）
      if (result.model) actualEmbeddingModel = result.model;
      log.debug({ batch: i / EMBED_BATCH_SIZE, size: batch.length }, '嵌入批次完成');
    }

    if (embeddings.length !== chunks.length) {
      throw new Error(`嵌入数量不匹配：chunks=${chunks.length}, embeddings=${embeddings.length}`);
    }

    // 维度校验分两层，缺一不可：
    //
    //   1) KB 配置 vs 模型返回 —— 说明配置写错了；
    //   2) **模型返回 vs 数据库列** —— 这一层原先漏了，是会直接崩掉的那层。
    //
    // 为什么第 2 层必须在应用层做：PostgreSQL 在列的 typmod 强制转换阶段就会
    // 报 "expected 1536 dimensions, not 3"，这早于任何 BEFORE INSERT 触发器，
    // 所以数据库侧没法给出可读提示（见 sql/06_embedding_dimension_guard.sql）。
    const expectedDims = document.knowledgeBase.dimensions;
    const actualDims = embeddings[0]?.length ?? 0;

    if (expectedDims !== actualDims) {
      throw new Error(
        `向量维度不匹配：知识库配置 ${expectedDims} 维，模型返回 ${actualDims} 维。` +
          '请在知识库设置里对齐 embedding 模型，或使用 dimensions 参数降维。',
      );
    }

    // 平台统一的列维度。与 packages/db/prisma/schema.prisma 的 vector(1536)
    // 以及 sql/06_embedding_dimension_guard.sql 的 app.embedding_dimensions() 必须一致。
    if (actualDims !== PLATFORM_EMBEDDING_DIMENSIONS) {
      throw new Error(
        `向量维度与平台不兼容：模型返回 ${actualDims} 维，但数据库仅支持 ${PLATFORM_EMBEDDING_DIMENSIONS} 维。` +
          `请改用支持 dimensions 参数降维到 ${PLATFORM_EMBEDDING_DIMENSIONS} 的模型，` +
          '或换用原生 1536 维的嵌入模型（如 text-embedding-3-small）。',
      );
    }

    // 5) 事务内替换 chunks（先删后写 = 幂等）
    const totalTokens = chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);
    chunkCountForLog = chunks.length;
    totalTokensForLog = totalTokens;

    const innerPending = await withTenant<PendingDeliveryIds>(
      tenantId,
      async (tx) => {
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
            // 与原来一致：缺嵌入的 chunk 跳过（上游已保证数量一致，这里是防御）
            if (!chunk || !vector) continue;
            rows.push(
              Prisma.sql`(${chunk.ordinal}::int, ${chunk.content}, ${chunk.tokenCount}::int, ${JSON.stringify(chunk.metadata)}::jsonb, ${`[${vector.join(',')}]`}::vector)`,
            );
          }
          if (rows.length === 0) continue;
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
            WHERE d.id = ${documentId}
          `;
        }

        await tx.document.update({
          where: { id: documentId },
          data: {
            status: 'READY',
            indexedAt: new Date(),
            tokenCount: totalTokens,
            // PDF 才有页数；其他格式为 null。之前这里写死 null，白丢了信息
            pageCount: prepared.pageCount,
            metadata: prepared.documentMetadata as never,
            errorMessage: null,
          },
        });

        // 嵌入成本：此前完全没有记录（白丢成本）。
        // 与 chunks 写入同事务：chunks 成功但计费没写 = 成本永久丢失。
        if (embeddingTokens > 0) {
          await recordUsage(tx, {
            tenantId,
            projectId: document.knowledgeBase.projectId,
            kind: 'EMBEDDING_TOKENS',
            quantity: embeddingTokens,
            // 用**实际调用的模型**计费，不是知识库声明的模型（见上方说明）。
            // 网关没回模型名时回落到声明值，至少比完全不记好。
            model: actualEmbeddingModel ?? document.knowledgeBase.embeddingModel,
            provider: 'openai',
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
    getQueue(QUEUE_NAMES.WEBHOOK_DELIVER).add(
      'deliver',
      { deliveryId, tenantId },
      { jobId: `wh_${deliveryId}` },
    ),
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
    const updated = await tx.document.update({
      where: { id: documentId },
      data: { status: 'FAILED', errorMessage: message.slice(0, 1000) },
      select: { name: true, knowledgeBaseId: true },
    });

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
    getQueue(QUEUE_NAMES.WEBHOOK_DELIVER).add(
      'deliver',
      { deliveryId, tenantId },
      { jobId: `wh_${deliveryId}` },
    ),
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
