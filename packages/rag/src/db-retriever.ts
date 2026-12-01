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
  /**
   * 期望的查询向量维度（默认 1536，对应 ADR-013）。
   *
   * 允许覆盖的原因：单测用 3 维假向量就够，不必构造 1536 个数字；
   * 将来换维度时改这里，而不是在 rag 包里硬编码业务常量。
   */
  expectedDimensions?: number;
}

const DEFAULT_PER_ROUTE = 30;

/** SAVEPOINT 隔离的执行结果 */
type IsolatedResult<T> = { ok: true; value: T } | { ok: false; error: unknown };
type IsolatedRunner = <T>(label: string, fn: () => Promise<T>) => Promise<IsolatedResult<T>>;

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

  /** 向量路：取查询向量（必要时在事务内现算）→ 维度校验 → 向量 SQL */
  private async vectorSearchChunks(
    executor: SearchExecutor,
    params: {
      tenantId: string;
      knowledgeBaseIds: string[];
      query: string;
      queryVector?: number[];
      perRouteLimit: number;
      minScore?: number;
      expectedDimensions?: number;
    },
  ): Promise<RetrievedChunk[]> {
    /**
     * 只有显式声明 `computeVectorInsideTransaction: true` 时才会走到
     * `embedQuery` —— 那会把外部 HTTP 拉进事务（最长 60s）。
     * 生产代码不该用那个分支，见 `VectorInput` 的说明。
     */
    const vector = params.queryVector ?? (await this.options.embedQuery(params.query));

    /**
     * 维度校验：与数据库 CHECK 约束同源（ADR-013 的 1536）。
     *
     * 可通过 `expectedDimensions` 覆盖（测试与未来换模型时用）。
     * 默认值来自平台常量，**不在 rag 包里硬编码** —— 那会让
     * 这个纯函数包依赖具体业务配置。
     */
    const expected = params.expectedDimensions ?? this.options.expectedDimensions ?? 1536;
    if (vector.length !== expected) {
      throw new Error(
        `查询向量维度错误：期望 ${expected}，实际 ${vector.length}。` +
          '检查 EMBEDDING_MODEL 是否与平台向量列一致。',
      );
    }

    const rows = await executor.query<SearchRow>(VECTOR_SEARCH_SQL, [
      params.tenantId,
      params.knowledgeBaseIds,
      `[${vector.join(',')}]`,
      params.perRouteLimit,
    ]);
    const minScore = params.minScore ?? this.options.minVectorScore ?? 0;
    return rows.map(toChunk).filter((c) => (c.vectorScore ?? 0) >= minScore);
  }

  /** 关键词路（tsvector） */
  private async keywordSearchChunks(
    executor: SearchExecutor,
    params: {
      tenantId: string;
      knowledgeBaseIds: string[];
      query: string;
      perRouteLimit: number;
    },
  ): Promise<RetrievedChunk[]> {
    const rows = await executor.query<SearchRow>(KEYWORD_SEARCH_SQL, [
      params.tenantId,
      params.knowledgeBaseIds,
      params.query,
      params.perRouteLimit,
    ]);
    return rows.map(toChunk);
  }

  /** trigram 兜底路：这是中文检索**实际生效的那条路**，不是可选优化 */
  private async trigramSearchChunks(
    executor: SearchExecutor,
    params: {
      tenantId: string;
      knowledgeBaseIds: string[];
      keywords: string[];
      perRouteLimit: number;
    },
  ): Promise<RetrievedChunk[]> {
    const rows = await executor.query<SearchRow>(TRIGRAM_SEARCH_SQL, [
      params.tenantId,
      params.knowledgeBaseIds,
      params.keywords,
      params.perRouteLimit,
    ]);
    return rows.map(toChunk);
  }

  /**
   * 关键词路（tsvector）+ trigram 兜底。
   *
   * 注意中文的实际行为：`simple` 配置按标点切词，会把「退款政策：七天无理由退货」
   * 变成两个词条 `退款政策` / `七天无理由退货`，**整段中文是一个词条**。
   * 所以查询「退款」时 tsquery 是 `'退款'`，与 `退款政策` 不相等 → 匹配失败。
   * 实测：to_tsvector('simple','退款政策：七天无理由退货') @@ websearch_to_tsquery('simple','退款') = false
   *
   * 结论：中文场景下 tsvector 路几乎只对「完整词条完全一致」有效，
   *       真正起作用的是下面的 trigram 兜底。英文则 tsvector 效果正常。
   */
  private async keywordRoutes(
    executor: SearchExecutor,
    params: {
      tenantId: string;
      knowledgeBaseIds: string[];
      query: string;
      perRouteLimit: number;
      enableKeyword: boolean;
    },
    runIsolated: IsolatedRunner,
  ): Promise<Array<{ chunks: RetrievedChunk[]; weight?: number }>> {
    if (!params.enableKeyword) return [];
    const routes: Array<{ chunks: RetrievedChunk[]; weight?: number }> = [];
    const { tenantId, knowledgeBaseIds, query, perRouteLimit } = params;

    const keywordResult = await runIsolated('keyword', () =>
      this.keywordSearchChunks(executor, { tenantId, knowledgeBaseIds, query, perRouteLimit }),
    );

    if (keywordResult.ok) {
      if (keywordResult.value.length > 0) routes.push({ chunks: keywordResult.value });
    } else {
      // 记录而非静默：tsvector 路失败说明索引或 SQL 有问题，需要排查
      console.warn(
        '[rag] 关键词(tsvector)检索失败:',
        keywordResult.error instanceof Error ? keywordResult.error.message : keywordResult.error,
      );
    }

    // --- trigram 兜底 ---
    //
    // ⚠️ 必须传入**拆好的关键词数组**，不能传整句。
    //   整句 ILIKE 对自然语言问句永远匹配不到（文档里不会恰好有一模一样的整句），
    //   实测会导致中文检索静默退化为纯向量，而纯向量排序可能是错的。
    const keywords = extractKeywords(query);
    if (this.options.enableTrigram !== false && keywords.length > 0) {
      const trigramResult = await runIsolated('trigram', () =>
        this.trigramSearchChunks(executor, {
          tenantId,
          knowledgeBaseIds,
          keywords,
          perRouteLimit,
        }),
      );

      if (trigramResult.ok) {
        // 与 tsvector 路区分权重：子串匹配更粗，权重略低
        if (trigramResult.value.length > 0) {
          routes.push({ chunks: trigramResult.value, weight: 0.8 });
        }
      } else {
        // pg_trgm 扩展未安装时这里会失败。**必须记录**：
        // 一旦 trigram 不可用，中文检索会静默退化为纯向量检索，质量明显下降而不自知。
        console.warn(
          '[rag] trigram 检索不可用（可能缺少 pg_trgm 扩展），中文关键词召回将缺失:',
          trigramResult.error instanceof Error ? trigramResult.error.message : trigramResult.error,
        );
      }
    }

    return routes;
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

    /**
     * ⚠️ **每条路必须用 SAVEPOINT 隔离（P1-7）。**
     *
     *   JavaScript 的 try/catch 救不了 PostgreSQL 事务：
     *   一条 SQL 报错后事务立即进入 `25P02 (current transaction is aborted)`，
     *   **后续所有语句都会被拒** —— 包括本应降级生效的关键词路与 trigram 路。
     *
     *   实测场景：向量维度不匹配 → 向量路报错 → 事务中毒
     *   → 关键词路与 trigram 路全部失败 → 检索返回空
     *   → 用户看到"知识库没有相关内容"，而实际是三条路全废了。
     *
     *   SAVEPOINT 让失败的子事务可以回滚到该点，连接仍可用。
     */
    const runIsolated: IsolatedRunner = async <T>(
      label: string,
      fn: () => Promise<T>,
    ): Promise<IsolatedResult<T>> => {
      const savepoint = `sp_${label}`;
      try {
        await executor.query(`SAVEPOINT ${savepoint}`, []);
      } catch {
        // executor 不支持 SAVEPOINT（如内存实现）：退化为直接执行
        try {
          return { ok: true, value: await fn() };
        } catch (error) {
          return { ok: false, error };
        }
      }
      try {
        const value = await fn();
        await executor.query(`RELEASE SAVEPOINT ${savepoint}`, []).catch(() => undefined);
        return { ok: true, value };
      } catch (error) {
        // 回滚到保存点：连接恢复可用，后续路仍能执行
        await executor.query(`ROLLBACK TO SAVEPOINT ${savepoint}`, []).catch(() => undefined);
        return { ok: false, error };
      }
    };

    // --- 向量路 ---
    /**
     * ⚠️ **向量来源现在是判别联合，三种状态互斥（见 `VectorInput`）。**
     *
     *   1. `queryVector`            已算好 → 纯 SQL
     *   2. `skipVectorOnMissingQueryVector: true` → 跳走向量路
     *   3. `computeVectorInsideTransaction: true` → 允许在事务内调 embedQuery
     *
     *   类型层已经禁止"三个都不给"，所以这里不需要再判 `undefined` ——
     *   到了这一步，要么有向量、要么明确要求跳过、要么明确同意在事务内算。
     */
    const skipVector = options.skipVectorOnMissingQueryVector === true;
    if (shouldVectorSearch(query) && !skipVector) {
      const result = await runIsolated('vector', () =>
        this.vectorSearchChunks(executor, {
          tenantId,
          knowledgeBaseIds,
          query,
          queryVector: options.queryVector,
          perRouteLimit,
          minScore: options.minScore,
          expectedDimensions: options.expectedDimensions,
        }),
      );

      if (result.ok) {
        routes.push({ chunks: result.value });
      } else {
        // 向量路失败不应该让整个检索崩掉：关键词路仍可返回结果。
        // 但要记录下来，否则会静默变成「只有关键词」的低质量检索。
        console.warn(
          '[rag] 向量检索失败，降级为纯关键词检索:',
          result.error instanceof Error ? result.error.message : result.error,
        );
      }
    }

    // 关键词路（tsvector）+ trigram 兜底，见 keywordRoutes 的注释
    routes.push(
      ...(await this.keywordRoutes(
        executor,
        {
          tenantId,
          knowledgeBaseIds,
          query,
          perRouteLimit,
          enableKeyword: options.enableKeyword !== false,
        },
        runIsolated,
      )),
    );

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
 * 便捷工厂：把「原生 withTenant 事务」适配成 SearchExecutor。
 *
 * 用法（apps/worker 或 apps/api）：
 * ```ts
 * const retriever = createRetriever({
 *   embedQuery: (q) => gateway.embed('embed', [q]).then(r => r.embeddings[0]!),
 * });
 *
 * // ⚠️ 查询向量必须在**事务外**算好，失败就不传 ——
 * //    并且显式告诉 retriever "没有向量就跳过向量路"。
 * //    否则它会在事务内再调一次 embedQuery（外部 HTTP，最长 60s），
 * //    占着数据库连接并撞上事务超时。
 * let queryVector: number[] | undefined;
 * try {
 *   queryVector = await embedQuery(query);
 * } catch {
 *   // 降级为纯关键词检索
 * }
 *
 * const chunks = await withTenant(tenantId, (tx) =>
 *   retriever.retrieve({
 *     tenantId, knowledgeBaseIds, query,
 *     ...(queryVector ? { queryVector } : {}),
 *     skipVectorOnMissingQueryVector: true,
 *     executor: prismaExecutor(tx),
 *   })
 * );
 * ```
 *
 * 这两点由 `packages/contracts/src/invariants/retrieval.ts` 自动检查：
 * 生产代码里任何 `retrieve()` 调用漏了开关都会使 CI 失败。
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
