/**
 * 检索用的原生 SQL 片段。
 *
 * 为什么单独成文件：这些 SQL 是 RAG 质量与性能的核心，必须能被**独立验证**
 * （见 packages/db/src/verify-db.ts 与 apps/api 的集成测试），
 * 而不是埋在某个 service 里靠肉眼审查。
 *
 * 设计要点：
 *   1. 向量路用 `<=>`（cosine distance）+ HNSW 索引；
 *      必须与 sql/03_indexes.sql 里的 `vector_cosine_ops` 一致，否则索引不被使用。
 *   2. 关键词路用 tsvector + GIN；中文效果有限（simple 按字切），
 *      所以额外用 pg_trgm 做兜底子串匹配。
 *   3. 两路都**强制**带 tenant_id 与 knowledge_base_id 过滤：
 *      RLS 会兜底，但显式过滤才能让查询计划用上复合索引。
 *   4. 返回原始分数（vectorScore / keywordScore），融合在应用层用 RRF 做——
 *      这样融合策略可以改而不动 SQL，也便于单测。
 */

/**
 * 向量路。
 *
 * `SET LOCAL hnsw.ef_search` 必须在同一事务内设置：
 *   ef_search 默认 40，租户过滤会丢掉大量候选，提高到 100 补偿召回。
 *   SET LOCAL 只在当前事务生效，不会污染连接池里的其他请求。
 *
 * 参数顺序：$1 = tenantId, $2 = knowledgeBaseIds[], $3 = queryVector, $4 = limit
 */
export const VECTOR_SEARCH_SQL = `
SELECT
  c.id            AS chunk_id,
  c.document_id   AS document_id,
  d.name          AS document_name,
  c.content       AS content,
  c.metadata      AS metadata,
  1 - (c.embedding <=> $3::vector) AS vector_score
FROM document_chunks c
JOIN documents d ON d.id = c.document_id
WHERE c.tenant_id = $1
  AND c.knowledge_base_id = ANY($2::text[])
  AND c.embedding IS NOT NULL
ORDER BY c.embedding <=> $3::vector
LIMIT $4
`;

/**
 * 关键词路（tsvector）。
 *
 * `websearch_to_tsquery` 比 `plainto_tsquery` 更宽松：支持引号短语与 OR，
 * 且不会因为用户输入了符号就整句失效。
 * 用 simple 配置：中文按字符切分，虽不理想但可用；
 * 生产建议装 zhparser 或接 ES（见 docs/04）。
 *
 * 参数：$1 = tenantId, $2 = knowledgeBaseIds[], $3 = queryText, $4 = limit
 */
export const KEYWORD_SEARCH_SQL = `
SELECT
  c.id            AS chunk_id,
  c.document_id   AS document_id,
  d.name          AS document_name,
  c.content       AS content,
  c.metadata      AS metadata,
  ts_rank(c.content_tsv, websearch_to_tsquery('simple', $3)) AS keyword_score
FROM document_chunks c
JOIN documents d ON d.id = c.document_id
WHERE c.tenant_id = $1
  AND c.knowledge_base_id = ANY($2::text[])
  AND c.content_tsv @@ websearch_to_tsquery('simple', $3)
ORDER BY keyword_score DESC
LIMIT $4
`;

/**
 * 关键词路兜底（pg_trgm / ILIKE 子串匹配）。
 *
 * 为什么这条路径对中文是**刚需**而不是可选优化：
 *   `to_tsvector('simple','退款政策：七天无理由退货')` 会产出词条 `退款政策`、`七天无理由退货`
 *   —— 按标点切，整段中文是一个词条。所以查询「退款」的 tsquery `'退款'` 匹配不到 `退款政策`。
 *   实测该匹配返回 false。而 `content ILIKE '%退款%'` 能命中。
 *   结论：中文场景下真正起作用的是这条 ILIKE 路（见 docs/04 §2.3.1）。
 *
 * 为什么用 ILIKE 而不是 similarity()：
 *   ILIKE 命中子串（「退款」→「退款政策」），语义正确；
 *   similarity() 衡量整体相似度，短查询 vs 长段落分数很低，
 *   反而容易把「长度相近但无关」的内容排到前面。
 *   pg_trgm 的 GIN 索引同样能加速 ILIKE，性能可接受。
 *
 * 参数：$1 = tenantId, $2 = knowledgeBaseIds[], $3 = 子串模式（已带 %）, $4 = limit
 */
export const TRIGRAM_SEARCH_SQL = `
SELECT
  c.id            AS chunk_id,
  c.document_id   AS document_id,
  d.name          AS document_name,
  c.content       AS content,
  c.metadata      AS metadata,
  -- 用命中位置给一个粗分：越靠前越可能相关（0.5~1.0）
  GREATEST(0.5, 1.0 - (position(lower($3) in lower(c.content)) - 1) * 0.01) AS keyword_score
FROM document_chunks c
JOIN documents d ON d.id = c.document_id
WHERE c.tenant_id = $1
  AND c.knowledge_base_id = ANY($2::text[])
  AND c.content ILIKE $3
ORDER BY keyword_score DESC, length(c.content) ASC
LIMIT $4
`;

/** 设置 HNSW 召回参数（必须在事务内执行） */
export const SET_EF_SEARCH_SQL = (efSearch: number): string =>
  `SELECT set_config('hnsw.ef_search', '${Math.max(1, Math.min(1000, Math.floor(efSearch)))}', true)`;

/** 判断查询是否值得走向量路（空查询或纯符号不值得） */
export function shouldVectorSearch(query: string): boolean {
  return query.trim().length >= 2;
}

/** 判断是否值得走 trigram 路（短查询性价比最高） */
export function shouldTrigramSearch(query: string): boolean {
  const trimmed = query.trim();
  return trimmed.length >= 2 && trimmed.length <= 20;
}
