/**
 * 检索器实现。
 *
 * 设计原则：**不依赖 @orbit/db 或具体数据库驱动**。
 * 通过注入 `SearchExecutor`（执行 SQL）与 `EmbedQuery`（把查询文本转向量）来解耦：
 *   - 包本身保持纯逻辑，可在单测里用内存实现替换；
 *   - worker 与 api 各自注入自己的 prisma 实例（都在 withTenant 事务内）；
 *   - 未来换向量库时只改 executor，不改融合逻辑。
 */
import type { RetrievedChunk, RetrieveOptions, Retriever } from './retriever.js';
import { dedupeChunks, reciprocalRankFusion } from './retriever.js';
import {
  extractKeywords,
  KEYWORD_SEARCH_SQL,
  shouldVectorSearch,
  TRIGRAM_SEARCH_SQL,
  VECTOR_SEARCH_SQL,
} from './sql.js';

/** 一行原始检索结果（SQL 返回的列名与这里一致） */
export interface SearchRow {
  chunk_id: string;
  document_id: string;
  document_name: string;
  content: string;
  metadata: Record<string, unknown> | null;
  vector_score?: number | string | null;
  keyword_score?: number | string | null;
}

/**
 * SQL 执行器。
 *
 * 实现方注意：
 *   1. **必须**在租户上下文内执行（`withTenant(tenantId, ...)`），否则 RLS 会让结果为空；
 *   2. 必须支持参数化查询（$1/$2...），不要把用户输入拼进 SQL；
 *   3. `setConfig` 需要在同一事务/会话内执行，用于提高 hnsw.ef_search。
 */
export interface SearchExecutor {
  query<T = SearchRow>(sql: string, params: unknown[]): Promise<T[]>;
  /** 执行一个只影响会话配置的语句（set_config） */
  setConfig(key: string, value: string): Promise<void>;
}

export type EmbedQuery = (text: string) => Promise<number[]>;

export interface DbRetrieverOptions {
  /**
   * 把查询文本转向量。
   * 典型实现：`(q) => gateway.embed('embed', [q]).then(r => r.embeddings[0])`
   */
  embedQuery: EmbedQuery;
  /** 每个检索路径的默认召回数 */
  defaultPerRouteLimit?: number;
  /** HNSW ef_search，默认 100（默认 40 在租户过滤下召回不足） */
  efSearch?: number;
  /** 是否启用 trigram 兜底路，默认 true（中文 tsvector 效果差，必须兜底） */
  enableTrigram?: boolean;
  /** 向量相似度下限，低于此值丢弃，默认 0 */
  minVectorScore?: number;
}

const DEFAULT_PER_ROUTE = 30;

/** SQL 返回的 Decimal/numeric 在 pg 里可能是字符串，统一转数字 */
function toNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function toChunk(row: SearchRow): RetrievedChunk {
  const vectorScore = toNumber(row.vector_score);
  const keywordScore = toNumber(row.keyword_score);

  const page = row.metadata?.page;
  return {
    chunkId: row.chunk_id,
    documentId: row.document_id,
    documentName: row.document_name,
    content: row.content,
    score: 0, // 融合后再算
    ...(vectorScore !== undefined ? { vectorScore } : {}),
    ...(keywordScore !== undefined ? { keywordScore } : {}),
    ...(typeof page === 'number' ? { page } : {}),
    ...(row.metadata ? { metadata: row.metadata } : {}),
  };
}

export class DbRetriever implements Retriever {
  private readonly options: DbRetrieverOptions;

  constructor(options: DbRetrieverOptions) {
    this.options = options;
  }

  async retrieve(
    options: RetrieveOptions & { executor: SearchExecutor },
  ): Promise<RetrievedChunk[]> {
    const {
      tenantId,
      knowledgeBaseIds,
      query,
      topK = 8,
      perRouteLimit = this.options.defaultPerRouteLimit ?? DEFAULT_PER_ROUTE,
      rrfK = 60,
      executor,
    } = options;

    if (knowledgeBaseIds.length === 0 || query.trim().length === 0) return [];

    // 提高 HNSW 召回：租户过滤会丢掉大量候选，ef_search=40 明显不够。
    // 必须在同一会话内设置，所以放在最前面。
    await executor.setConfig('hnsw.ef_search', String(this.options.efSearch ?? 100));

    const routes: Array<{ chunks: RetrievedChunk[]; weight?: number }> = [];

    // --- 向量路 ---
    if (shouldVectorSearch(query)) {
      try {
        const vector = await this.options.embedQuery(query);
        const rows = await executor.query<SearchRow>(VECTOR_SEARCH_SQL, [
          tenantId,
          knowledgeBaseIds,
          `[${vector.join(',')}]`,
          perRouteLimit,
        ]);
        const minScore = options.minScore ?? this.options.minVectorScore ?? 0;
        const chunks = rows.map(toChunk).filter((c) => (c.vectorScore ?? 0) >= minScore);
        routes.push({ chunks });
      } catch (error) {
        // 向量路失败不应该让整个检索崩掉：关键词路仍可返回结果。
        // 但要记录下来，否则会静默变成「只有关键词」的低质量检索。
        console.warn(
          '[rag] 向量检索失败，降级为纯关键词检索:',
          error instanceof Error ? error.message : error,
        );
      }
    }

    // --- 关键词路（tsvector）---
    // 注意中文的实际行为：`simple` 配置按标点切词，会把「退款政策：七天无理由退货」
    // 变成两个词条 `退款政策` / `七天无理由退货`，**整段中文是一个词条**。
    // 所以查询「退款」时 tsquery 是 `'退款'`，与 `退款政策` 不相等 → 匹配失败。
    // 实测：to_tsvector('simple','退款政策：七天无理由退货') @@ websearch_to_tsquery('simple','退款') = false
    //
    // 结论：中文场景下 tsvector 路几乎只对「完整词条完全一致」有效，
    //       真正起作用的是下面的 trigram 兜底。英文则 tsvector 效果正常。
    if (options.enableKeyword !== false) {
      try {
        const rows = await executor.query<SearchRow>(KEYWORD_SEARCH_SQL, [
          tenantId,
          knowledgeBaseIds,
          query,
          perRouteLimit,
        ]);
        if (rows.length > 0) routes.push({ chunks: rows.map(toChunk) });
      } catch (error) {
        // 记录而非静默：tsvector 路失败说明索引或 SQL 有问题，需要排查
        console.warn(
          '[rag] 关键词(tsvector)检索失败:',
          error instanceof Error ? error.message : error,
        );
      }

      // --- trigram 兜底 ---
      // 这是中文检索**实际生效的那条路**，不是可选优化。
      //
      // ⚠️ 必须传入**拆好的关键词数组**，不能传整句。
      //   整句 ILIKE 对自然语言问句永远匹配不到（文档里不会恰好有一模一样的整句），
      //   实测会导致中文检索静默退化为纯向量，而纯向量排序可能是错的。
      const keywords = extractKeywords(query);
      if (this.options.enableTrigram !== false && keywords.length > 0) {
        try {
          const rows = await executor.query<SearchRow>(TRIGRAM_SEARCH_SQL, [
            tenantId,
            knowledgeBaseIds,
            keywords,
            perRouteLimit,
          ]);
          // 与 tsvector 路区分权重：子串匹配更粗，权重略低
          if (rows.length > 0) routes.push({ chunks: rows.map(toChunk), weight: 0.8 });
        } catch (error) {
          // pg_trgm 扩展未安装时这里会失败。**必须记录**：
          // 一旦 trigram 不可用，中文检索会静默退化为纯向量检索，质量明显下降而不自知。
          console.warn(
            '[rag] trigram 检索不可用（可能缺少 pg_trgm 扩展），中文关键词召回将缺失:',
            error instanceof Error ? error.message : error,
          );
        }
      }
    }

    if (routes.length === 0) return [];

    const fused = reciprocalRankFusion(routes, rrfK);
    const deduped = dedupeChunks(fused);
    return deduped.slice(0, topK);
  }

  /** 默认重排：按融合分排序（真正的语义重排留给 M3 接 rerank 模型） */
  async rerank(_query: string, chunks: RetrievedChunk[], topK: number): Promise<RetrievedChunk[]> {
    return [...chunks].sort((a, b) => b.score - a.score).slice(0, topK);
  }
}

/**
 * 便捷工厂：把「原生的 withTenant 事务」适配成 SearchExecutor。
 *
 * 用法（apps/worker 或 apps/api）：
 * ```ts
 * const retriever = createRetriever({
 *   embedQuery: (q) => gateway.embed('embed', [q]).then(r => r.embeddings[0]!),
 * });
 * const chunks = await withTenant(tenantId, (tx) =>
 *   retriever.retrieve({
 *     tenantId, knowledgeBaseIds, query,
 *     executor: prismaExecutor(tx),
 *   })
 * );
 * ```
 */
export function createRetriever(options: DbRetrieverOptions): DbRetriever {
  return new DbRetriever(options);
}

/** 把 Prisma 事务客户端适配成 SearchExecutor（避免 rag 包依赖 @orbit/db） */
export interface PrismaLikeTx {
  $queryRawUnsafe<T = unknown>(sql: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>;
}

export function prismaExecutor(tx: PrismaLikeTx): SearchExecutor {
  return {
    async query<T = SearchRow>(sql: string, params: unknown[]): Promise<T[]> {
      const rows = await tx.$queryRawUnsafe<T[]>(sql, ...params);
      return Array.isArray(rows) ? rows : [];
    },
    async setConfig(key: string, value: string): Promise<void> {
      // set_config 的第三参数 true = 仅当前事务生效，不污染连接池
      await tx.$executeRawUnsafe(`SELECT set_config($1, $2, true)`, key, value);
    },
  };
}

/** 供测试与本地开发：内存实现，不连数据库 */
export function createInMemoryExecutor(rows: SearchRow[]): SearchExecutor {
  return {
    async query<T = SearchRow>(_sql: string, params: unknown[]): Promise<T[]> {
      // 简易模拟：按 knowledge_base 过滤由调用方保证，这里只做粗筛
      const queryText = String(params[2] ?? '');
      const matched = rows.filter(
        (r) => !queryText || r.content.includes(queryText.replace(/%/g, '')),
      );
      return (matched.length > 0 ? matched : rows) as unknown as T[];
    },
    async setConfig(): Promise<void> {
      // no-op
    },
  };
}
