/**
 * @orbit/rag —— 文档切分与检索。
 *
 * 只做「纯函数 + 接口」：不连数据库、不连网络。
 * 真正的向量检索 SQL 在 apps/worker 与 apps/api 里通过注入的 Retriever 实现，
 * 这样这个包可以在测试与浏览器环境（未来做本地预览）里直接跑。
 */
export {
  type Chunk,
  type ChunkOptions,
  type ChunkStrategy,
  chunkDocument,
  normalizeText,
} from './chunker.js';
export {
  type ChunkStrategyName,
  looksLikeMarkdown,
  resolveChunkStrategy,
} from './chunking-strategy.js';
export {
  createInMemoryExecutor,
  createRetriever,
  DbRetriever,
  type DbRetrieverOptions,
  type EmbedQuery,
  type PrismaLikeTx,
  prismaExecutor,
  type SearchExecutor,
  type SearchRow,
} from './db-retriever.js';
export {
  isAsyncFormat,
  type ParsedDocument,
  type ParserFn,
  parseCsv,
  parseDocumentAsync,
  parseHtml,
  parseJson,
  parseMarkdown,
  parsePlainText,
  resolveParser,
  type SupportedMimeType,
  UnsupportedFormatError,
} from './parsers.js';
export {
  PdfEncryptedError,
  PdfNoTextError,
  type PdfParseResult,
  pageForOffset,
  parsePdf,
} from './pdf.js';
export {
  buildContextBlock,
  dedupeChunks,
  jaccardSimilarity,
  RAG_SYSTEM_PROMPT,
  type RetrievedChunk,
  type RetrieveOptions,
  type Retriever,
  reciprocalRankFusion,
  selectWithinBudget,
} from './retriever.js';
export {
  extractKeywords,
  KEYWORD_SEARCH_SQL,
  SET_EF_SEARCH_SQL,
  shouldTrigramSearch,
  shouldVectorSearch,
  TRIGRAM_SEARCH_SQL,
  VECTOR_SEARCH_SQL,
} from './sql.js';
