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
  -- 评分：按**词长加权**的命中率（0~1）。
  --
  -- 为什么加权而不是简单计数：
  --   查询「API 密钥最多能创建几个」拆出 ["API", "密钥最多", "最多创建", ...]。
  --   "API" 在 5 个章节都出现（泛词），"密钥最多" 只在该章节出现（区别词）。
  --   简单计数会把泛词的命中算成同等功劳，导致 429 章节与目标章节同分，
  --   再按长度排序时短块（429 章节）反而排到第一 —— 实测就是这样。
  --
  --   用 length(kw) 加权后，长词（更具体）贡献更大，排序回到正确位置。
  (
    WITH hits AS (
      SELECT length(kw) AS w
      FROM unnest($3::text[]) AS kw
      WHERE c.content ILIKE '%' || kw || '%'
    )
    SELECT COALESCE(sum(w), 0)::float
         / GREATEST((SELECT COALESCE(sum(length(k)), 1) FROM unnest($3::text[]) AS k), 1)
    FROM hits
  ) AS keyword_score
FROM document_chunks c
JOIN documents d ON d.id = c.document_id
WHERE c.tenant_id = $1
  AND c.knowledge_base_id = ANY($2::text[])
  -- 任一关键词命中即入选（命中质量在分数上体现）
  AND EXISTS (
    SELECT 1 FROM unnest($3::text[]) AS kw
    WHERE c.content ILIKE '%' || kw || '%'
  )
ORDER BY keyword_score DESC, length(c.content) ASC
LIMIT $4
`;

/**
 * 把关键词里的 LIKE 通配符转义。
 *
 * ⚠️ 不转义会让普通查询变成"匹配全库"。
 *
 *   关键词最终拼进 `content ILIKE '%' || kw || '%'`。
 *   如果用户输入含 `%`（如"50% 退款比例"）或 `_`（如 `rate_limit`），
 *   它们会被 SQL 当作**通配符**：
 *     `%` → 匹配任意长度
 *     `_` → 匹配任意单字符
 *
 *   极端情况：查询 `"%%"` 会命中**全库所有分块**，返回一堆无关结果；
 *   而 `"rate_limit"` 会把 `rateXlimit` 也匹配进来，语义错乱。
 *
 * 用反斜杠转义（SQL 里 ILIKE 默认转义符就是 `\`），并同时转义 `\` 自身。
 */
export function escapeLikePattern(keyword: string): string {
  return keyword.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * 把查询拆成用于子串匹配的关键词。
 *
 * ── 为什么必须拆 ──
 *
 * 早期直接用整句做 ILIKE：`content ILIKE '%两步验证的动态码多久刷新%'`。
 * 实测这类**自然语言问句永远匹配不到任何内容** —— 文档里不会恰好出现
 * 一模一样的整句。结果是 trigram 路对真实提问完全失效，
 * 中文检索静默退化为纯向量，而纯向量在这种查询上排序是错的
 * （实测含答案的块 sim=0.4011 排第 4，不含答案的 429 章节 sim=0.4921 排第 1）。
 *
 * ── 拆法（有意保守）──
 *
 * 1. 按标点/空白切分
 * 2. 去掉疑问词与停用词（"多久"、"什么"、"怎么"…），它们不承载检索意图
 * 3. 按「的/了/和」等虚词再切一层
 * 4. **不做滑动窗口** —— 早期试过按 4 字窗口补词，产出的「密钥最多」「最多创建」
 *    这类生造词在文档里根本不存在，既增加噪音又不增加召回。
 *    宁可少给几个词，也不要给生造词。
 *
 * 剩下的就是实词，交给 ILIKE 做子串匹配（中文里「密钥」能命中「API 密钥管理」）。
 */
/**
 * 可安全剥离的疑问短语。
 *
 * ⚠️ **只收多字短语，不收单字。**
 *
 * 单字（「是」「能」「否」「有」「会」）在中文里既是疑问成分也是实词成分：
 *   - "是否可以退款" 剥掉「是」→ "否可以退款"（还把语义弄反了）
 *   - "能否退款" 剥掉「能」→ "否退款"
 * 无法靠规则可靠区分，所以一律保留 —— 留着只是多一个词，
 * 剥错却会查到完全无关的内容。
 */
const KEYWORD_STOP_PHRASES = [
  '多长时间',
  '什么时候',
  '多久',
  '什么',
  '怎么',
  '如何',
  '怎样',
  '为什么',
  '哪些',
  '哪个',
  '请问',
  '我想',
  '想知道',
  '知道',
  '帮我',
  '查询',
];

/** 语气词：只在**末尾**剥（"…吗/呢/吧"），剥掉不影响语义 */
const TRAILING_PARTICLES = ['吗', '呢', '吧', '啊', '呀'];

/**
 * 在**疑问词与并列连接词**处断开。
 *
 * ── 为什么不能只按空白切 ──
 *
 * 中文问句通常**没有空格**。只按空白切的话，整句是一个 segment，
 * 而后续只保留**前缀片段** → 句尾的语义全部丢失。
 *
 * 实测（丢后半段）：
 *   "密钥过期后如何重新生成" → 只有「密钥过期后如」「密钥过期」「密钥过」
 *                              「重新生成」完全没出现
 *   "超出配额会返回什么状态码以及如何提升" → 「提升」丢失
 *
 * ── 怎么切 ──
 *
 * 在**疑问词与并列连接词**处断开：
 *   - 疑问词（如何/怎么/什么/多少/哪些…）：它们把句子分成「主题」与「疑问部分」
 *   - 并列连接词（以及/或者/还有/并且…）
 *
 * **不按单个虚词切**（「的」「是」「了」）—— 那会把词切碎，实测踩过。
 *
 * 这样 "密钥过期后如何重新生成" 得到：
 *   "密钥过期后" → "密钥过期"
 *   "重新生成"    → 完整保留 ✅
 */
const SEGMENT_SEPARATORS =
  /(?:以及如何|以及|并且|同时|还有|或者|还是|另外|然后|接着|再加上|而且|如何|怎么|怎样|什么|为什么|哪些|哪个|多少|多久)/gu;

/** 清洗单个分段：剥语气词与首尾疑问短语；不足 2 字返回 null */
function cleanKeywordSegment(segment: string): string | null {
  let cleaned = segment.trim();

  // 1) 末尾语气词
  for (const p of TRAILING_PARTICLES) {
    if (cleaned.length > p.length && cleaned.endsWith(p)) {
      cleaned = cleaned.slice(0, -p.length).trim();
    }
  }

  // 2) 首尾的多字疑问短语（循环，处理 "请问…多久" 这类首尾都有）
  let changed = true;
  while (changed && cleaned.length >= 2) {
    changed = false;
    for (const stop of KEYWORD_STOP_PHRASES) {
      // 只有剥掉后仍剩 ≥2 字才剥，避免把整词剥空
      if (cleaned.length > stop.length + 1 && cleaned.startsWith(stop)) {
        cleaned = cleaned.slice(stop.length).trim();
        changed = true;
      }
      if (cleaned.length > stop.length + 1 && cleaned.endsWith(stop)) {
        cleaned = cleaned.slice(0, -stop.length).trim();
        changed = true;
      }
    }
  }

  return cleaned.length >= 2 ? cleaned : null;
}

/**
 * 长片段额外拆出**前缀片段**（不做滑动窗口）。
 *
 * 例：「密钥最多创建几个」整体在文档里不存在，但前缀
 *     「密钥最多创建」「密钥最多」也不存在，而「密钥」存在 ——
 *     所以逐步缩短前缀，保留能在文档里命中的片段。
 *
 * 为什么只取前缀不取中间/后缀：
 *   「密钥最多创建几个」的语义重心在开头（密钥），中文问句通常「主题在前、疑问在后」。
 *   取中间会切出「最多创建」这类无意义的组合（实测毫无召回）。
 *
 * ⚠️ **最短前缀仍要求 ≥3 字**。
 *   2 字前缀太短，会切出「是否」「两步」「情况」这类泛词 ——
 *   它们在几乎每个块里都出现，命中等于没命中，反而稀释排序权重。
 */
function prefixFragments(cleaned: string): string[] {
  if (cleaned.length <= 4) return [];
  return [6, 4, 3].filter((len) => len < cleaned.length).map((len) => cleaned.slice(0, len));
}

export function extractKeywords(query: string, maxKeywords = 8): string[] {
  const normalized = query
    .replace(/[，。？！、；：""''（）【】《》,.?!;:()[\]<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const segments = normalized
    .split(SEGMENT_SEPARATORS)
    .flatMap((part) => part.split(' '))
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);

  const words: string[] = [];
  for (const seg of segments) {
    const cleaned = cleanKeywordSegment(seg);
    if (!cleaned) continue;

    words.push(cleaned);
    words.push(...prefixFragments(cleaned));
  }

  // 去重 + 截断，按长度降序（长词更有区分度，也优先被加权）
  const unique = [...new Set(words)].filter((w) => w.length >= 2);
  unique.sort((a, b) => b.length - a.length);

  /**
   * ⚠️ 返回前必须转义 LIKE 通配符。
   *
   * 这些值最终拼进 `content ILIKE '%' || kw || '%'`。
   * 不转义的话，用户输入里的 `%` / `_` 会被当作通配符：
   *   "50%"  →  匹配任意内容（等于没有过滤）
   *   "%%"   →  命中全库所有分块
   *   "rate_limit" 会把 rateXlimit 也匹配进来
   *
   * 转义放在这里（而不是 SQL 侧）的原因：调用方拿到的是可直接参数化的安全值，
   * 不会有人忘记转义。
   */
  return unique.slice(0, maxKeywords).map(escapeLikePattern);
}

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
