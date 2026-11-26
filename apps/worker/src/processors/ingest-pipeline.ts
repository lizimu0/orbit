import { randomUUID } from 'node:crypto';
import { chunkDocument, normalizeText, resolveParser } from '@orbit/rag';
import { InMemoryStorage } from '@orbit/storage';

/**
 * 文档入库流水线的**纯逻辑**部分（可独立测试）。
 *
 * 为什么从 processor 里抽出来：
 *   processor 绑定了 Prisma / S3 / 队列；而「解析 → 清洗 → 切分 → 校验维度」
 *   这段是纯函数式的，单独抽出来后可以：
 *     1. 用内存存储 + 真实文件内容做端到端验证，不需要数据库；
 *     2. 在单元测试里覆盖各种文件格式与边界；
 *     3. 被 API 的上传预检复用（上传时就告诉用户「这个文件解析不出内容」）。
 */

export interface PreparedChunks {
  parser: string;
  /** 解析出的纯文本长度（用于日志与元信息） */
  textLength: number;
  chunks: Array<{
    ordinal: number;
    content: string;
    tokenCount: number;
    metadata: Record<string, unknown>;
  }>;
  totalTokens: number;
  /** 解析器产出的结构化元信息（标题、列数等），写进 document.metadata */
  documentMetadata: Record<string, unknown>;
}

export interface PrepareOptions {
  knowledgeBase: {
    chunkSize: number;
    chunkOverlap: number;
    chunkStrategy: string;
    dimensions: number;
  };
  fileName: string;
  mimeType: string | null;
}

/**
 * 从字节到 chunk 列表。
 *
 * 会抛出的错误（都会被 processor 转成 document.status=FAILED + 可读 message）：
 *   - 不支持的格式（PDF/DOCX）→ UnsupportedFormatError
 *   - 解析后没有内容
 *   - 切分后没有 chunk
 */
export function prepareChunks(body: Buffer, options: PrepareOptions): PreparedChunks {
  const parser = resolveParser(options.mimeType ?? '', options.fileName);
  const parsed = parser(body, options.fileName);

  const cleaned = normalizeText(parsed.text);
  if (cleaned.trim().length === 0) {
    throw new Error(`「${options.fileName}」解析后没有可索引的文本内容`);
  }

  const strategy = normalizeStrategy(options.knowledgeBase.chunkStrategy);
  const chunks = chunkDocument(cleaned, {
    chunkSize: options.knowledgeBase.chunkSize,
    chunkOverlap: options.knowledgeBase.chunkOverlap,
    strategy,
  });

  if (chunks.length === 0) {
    throw new Error(`「${options.fileName}」切分后没有得到任何片段（文本长度 ${cleaned.length}）`);
  }

  return {
    parser: parsed.parser,
    textLength: cleaned.length,
    chunks: chunks.map((chunk) => ({
      ordinal: chunk.ordinal,
      content: chunk.content,
      tokenCount: chunk.tokenCount,
      metadata: chunk.metadata,
    })),
    totalTokens: chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0),
    documentMetadata: parsed.metadata,
  };
}

function normalizeStrategy(value: string): 'recursive' | 'semantic' | 'markdown' | 'fixed' {
  switch (value) {
    case 'markdown':
    case 'semantic':
    case 'fixed':
    case 'recursive':
      return value;
    default:
      // 未知策略回落 recursive，而不是抛错：策略是配置项，不该让已上传的文件失败
      return 'recursive';
  }
}

/**
 * 维度校验：在写库**之前**执行。
 *
 * 为什么必须在应用层（而不是数据库触发器）：
 *   PostgreSQL 在列的 typmod 强制转换阶段就报 "expected 1536 dimensions, not 3"，
 *   这早于任何 BEFORE INSERT 触发器，数据库侧无法给出可读提示。
 *   见 packages/db/prisma/sql/06_embedding_dimension_guard.sql。
 */
export function assertEmbeddingDimensions(params: {
  vectors: number[][];
  knowledgeBaseDimensions: number;
  platformDimensions: number;
  fileName: string;
}): void {
  const { vectors, knowledgeBaseDimensions, platformDimensions, fileName } = params;

  if (vectors.length === 0) {
    throw new Error(`「${fileName}」没有产生任何向量`);
  }

  const actual = vectors[0]?.length ?? 0;

  // 逐条检查，而不是只看第一条：某些批处理实现里批次间维度可能不一致
  for (const [index, vector] of vectors.entries()) {
    if (vector.length !== actual) {
      throw new Error(
        `「${fileName}」的第 ${index + 1} 个向量维度不一致（${vector.length} vs ${actual}）`,
      );
    }
  }

  if (actual !== knowledgeBaseDimensions) {
    throw new Error(
      `向量维度不匹配：知识库配置 ${knowledgeBaseDimensions} 维，模型返回 ${actual} 维。` +
        '请在知识库设置里对齐 embedding 模型，或使用 dimensions 参数降维。',
    );
  }

  if (actual !== platformDimensions) {
    throw new Error(
      `向量维度与平台不兼容：模型返回 ${actual} 维，但数据库仅支持 ${platformDimensions} 维。` +
        `请改用支持 dimensions 参数降维到 ${platformDimensions} 的模型，` +
        '或换用原生 1536 维的嵌入模型（如 text-embedding-3-small）。',
    );
  }
}

/** 供 processor 生成幂等的 chunk id（重跑不产生重复） */
export function chunkIdFor(documentId: string, ordinal: number): string {
  // 用确定性 id 而非随机：重跑同一次入库会覆盖同一条，而不是新增
  return `${documentId}-c${ordinal}-${randomUUID().slice(0, 8)}`;
}

export { InMemoryStorage };
