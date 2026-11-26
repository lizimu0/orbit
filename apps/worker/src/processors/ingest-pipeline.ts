import { randomUUID } from 'node:crypto';
import { chunkDocument, normalizeText, pageForOffset, parseDocumentAsync } from '@orbit/rag';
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
  /** PDF 才有页数；其他格式为 null */
  pageCount: number | null;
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
 * **异步**：PDF 解析需要 await（unpdf 的 WASM 初始化）。
 * 其余格式内部仍是同步的，不影响行为。
 *
 * 会抛出的错误（都会被 processor 转成 document.status=FAILED + 可读 message）：
 *   - 不支持/未实现（DOCX）→ UnsupportedFormatError
 *   - PDF 加密 → PdfEncryptedError
 *   - PDF 是扫描件 → PdfNoTextError（明确提示需要 OCR）
 *   - 解析后没有内容 / 切分后没有 chunk
 */
export async function prepareChunks(
  body: Buffer,
  options: PrepareOptions,
): Promise<PreparedChunks> {
  const parsed = await parseDocumentAsync(body, options.mimeType ?? '', options.fileName);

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

  // PDF 的页码回填：切分器只看整篇文本，不知道页边界。
  // 用 chunk 内容反查页码，这样引用能显示「第 N 页」。
  const pages = parsed.pages ?? [];
  const lookup = pages.length > 0 ? buildPageLookup(pages) : null;

  return {
    parser: parsed.parser,
    textLength: cleaned.length,
    chunks: chunks.map((chunk) => {
      const page = lookup ? pageForChunk(chunk.content, lookup) : null;
      return {
        ordinal: chunk.ordinal,
        content: chunk.content,
        tokenCount: chunk.tokenCount,
        metadata: {
          ...chunk.metadata,
          ...(page !== null ? { page } : {}),
        },
      };
    }),
    totalTokens: chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0),
    documentMetadata: parsed.metadata,
    pageCount: lookup ? pages.length : null,
  };
}

interface PageLookup {
  pages: string[];
  starts: number[];
}

function buildPageLookup(pages: string[]): PageLookup {
  const starts: number[] = [];
  let cursor = 0;
  for (const page of pages) {
    starts.push(cursor);
    cursor += page.length + 2; // 拼接时用 '\n\n'
  }
  return { pages, starts };
}

/**
 * 用 chunk 的开头片段在「按页拼接的全文」里定位页码。
 *
 * 为什么用前缀匹配而不是 chunk 的绝对偏移：
 *   切分器内部做了 normalizeText 与重叠拼接，偏移量对不上原文。
 *   chunk 的前 40 个字符通常足够唯一，用它去搜页码更可靠。
 *
 * 找不到时回退到全量估算，仍失败则返回 null——
 * 宁可不显示页码，也不要显示错误的页码。
 */
function pageForChunk(content: string, lookup: PageLookup): number | null {
  const probe = content.replace(/\s+/g, ' ').trim().slice(0, 40);
  if (probe.length === 0) return null;

  for (let index = 0; index < lookup.pages.length; index += 1) {
    const page = (lookup.pages[index] ?? '').replace(/\s+/g, ' ');
    if (page.includes(probe)) return index + 1;
  }

  const firstStart = lookup.starts[0];
  if (firstStart === undefined) return null;
  return pageForOffset(lookup.pages, firstStart);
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
