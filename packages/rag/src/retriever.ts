/**
 * 检索器。
 *
 * 混合检索（hybrid search）是 RAG 效果的关键：
 *   - 向量召回：抓语义相似（同义改写、跨语言）
 *   - 关键词召回：抓精确匹配（产品型号、错误码、人名）
 * 两路结果用 RRF（Reciprocal Rank Fusion）融合，不需要调分数尺度，鲁棒性好。
 *
 * 本包不直接依赖 @orbit/db：检索器的 SQL 由调用方注入，
 * 这样既能被 worker 复用，也能在测试里用内存实现替换。
 */

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  documentName: string;
  content: string;
  /** 融合后的排序分，越大越相关 */
  score: number;
  /** 向量相似度（0~1），仅向量路有值 */
  vectorScore?: number;
  /** 关键词相关度（ts_rank），仅关键词路有值 */
  keywordScore?: number;
  page?: number | null;
  metadata?: Record<string, unknown>;
}

export interface RetrieveOptions {
  tenantId: string;
  knowledgeBaseIds: string[];
  query: string;
  topK?: number;
  /** 每路召回数量，最终融合后取 topK */
  perRouteLimit?: number;
  /** 相似度阈值，低于此值的向量结果丢弃 */
  minScore?: number;
  /** 是否启用关键词路，默认 true */
  enableKeyword?: boolean;
  /**
   * 预先算好的查询向量。
   *
   * ⚠️ **强烈建议传入（P1-7）。**
   *
   *   不给的话 retriever 会在**事务内**调 `embedQuery` —— 那是一次外部 HTTP
   *   调用（最长 60s），期间一直占着数据库连接，且会撞上 15s 的事务超时。
   *   并发几个检索就能把连接池占满。
   *
   *   传入后，向量检索变成纯 SQL（无网络），事务时间可忽略。
   */
  queryVector?: number[];
  /**
   * 期望的查询向量维度（默认 1536，对应 ADR-013）。
   *
   * 允许覆盖的原因：
   *   - 单测用 3 维假向量即可，不必构造 1536 个数字
   *   - 将来换维度时这里跟着改，而不是在库里硬编码
   */
  expectedDimensions?: number;
  /** RRF 常数，默认 60（经验值，越大越平滑） */
  rrfK?: number;
  /**
   * 没拿到 `queryVector` 时**直接跳过向量路**，不要在事务内补算（P2-1）。
   *
   * ── 为什么需要这个开关 ──
   *
   *   调用方的典型流程是「**在事务外**先算查询向量 → 失败则降级为纯关键词」。
   *   但如果调用方算失败了，它只能不传 `queryVector` —— 而 retriever 看到
   *   没有向量，就会在**事务内**再调一次 `embedQuery`。
   *
   *   于是"降级"变成了"在更糟的位置重试"：
   *     - 外部 HTTP 进入事务，占着连接等 60s，撞 15s 事务超时
   *     - 同一个故障点再失败一次，日志里出现两条一模一样的错
   *     - 并发检索时把连接池占满，连带其他接口一起变慢
   *
   *   设为 true 表示「没传向量就是算不出来，跳过向量路」。
   *   默认 false，保留旧行为给"我真的想让你在这里算"的单测与脚本。
   */
  skipVectorOnMissingQueryVector?: boolean;
}

export interface Retriever {
  retrieve(options: RetrieveOptions): Promise<RetrievedChunk[]>;
  /** 给一组 chunk 做重排；没有 rerank 模型时退化为按 score 排序 */
  rerank?(query: string, chunks: RetrievedChunk[], topK: number): Promise<RetrievedChunk[]>;
}

/**
 * RRF 融合：score = Σ 1 / (k + rank)
 *
 * 好处：两路分数量纲不同（余弦相似度 0~1 vs ts_rank 任意正数）时不需要归一化，
 * 只看「排名」即可。这是工业界最稳的融合方式。
 */
export function reciprocalRankFusion(
  routes: Array<{ chunks: RetrievedChunk[]; weight?: number }>,
  k = 60,
): RetrievedChunk[] {
  const merged = new Map<string, RetrievedChunk & { fusedScore: number }>();

  for (const route of routes) {
    const weight = route.weight ?? 1;
    route.chunks.forEach((chunk, index) => {
      const contribution = weight / (k + index + 1);
      const existing = merged.get(chunk.chunkId);
      if (existing) {
        existing.fusedScore += contribution;
        existing.vectorScore ??= chunk.vectorScore;
        existing.keywordScore ??= chunk.keywordScore;
      } else {
        merged.set(chunk.chunkId, { ...chunk, fusedScore: contribution });
      }
    });
  }

  return [...merged.values()]
    .sort((a, b) => b.fusedScore - a.fusedScore)
    .map(({ fusedScore, ...chunk }) => ({ ...chunk, score: fusedScore }));
}

/**
 * 去重：同一文档相邻 chunk 内容高度重叠时合并，
 * 避免把 3 段几乎一样的话塞进上下文浪费 token。
 */
export function dedupeChunks(
  chunks: RetrievedChunk[],
  similarityThreshold = 0.9,
): RetrievedChunk[] {
  const kept: RetrievedChunk[] = [];
  for (const chunk of chunks) {
    const isDuplicate = kept.some(
      (existing) =>
        existing.documentId === chunk.documentId &&
        jaccardSimilarity(existing.content, chunk.content) > similarityThreshold,
    );
    if (!isDuplicate) kept.push(chunk);
  }
  return kept;
}

/** 按词集合的 Jaccard 相似度，用于快速去重（不追求精确） */
export function jaccardSimilarity(a: string, b: string): number {
  const tokenize = (text: string): Set<string> => {
    const tokens = new Set<string>();
    const normalized = text.replace(/\s+/g, '');
    for (let i = 0; i < normalized.length - 1; i += 1) {
      tokens.add(normalized.slice(i, i + 2)); // 中文用 bigram
    }
    return tokens;
  };
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  return intersection / (setA.size + setB.size - intersection);
}

/**
 * 上下文预算：把检索结果塞进 prompt 时，必须留出回答空间。
 * 返回按 score 排序、总 token 不超预算的前 N 个 chunk。
 */
export function selectWithinBudget(
  chunks: RetrievedChunk[],
  budgetTokens: number,
  estimateTokens: (text: string) => number,
): RetrievedChunk[] {
  const selected: RetrievedChunk[] = [];
  let used = 0;
  for (const chunk of chunks) {
    const cost = estimateTokens(chunk.content);
    if (used + cost > budgetTokens) break;
    selected.push(chunk);
    used += cost;
  }
  return selected;
}

/**
 * 构造带引用的上下文块。
 * 用 [1] [2] 标注，让模型能在回答里引用，前端可点击跳回原文。
 */
export function buildContextBlock(chunks: RetrievedChunk[]): string {
  return chunks
    .map((chunk, index) => {
      const location = chunk.page ? `，第 ${chunk.page} 页` : '';
      return `[${index + 1}] 来源：《${chunk.documentName}》${location}\n${chunk.content}`;
    })
    .join('\n\n---\n\n');
}

/** 系统提示词：约束模型只依据上下文回答，避免幻觉 */
export const RAG_SYSTEM_PROMPT = `你是知识库问答助手。请严格依据「参考资料」回答用户问题。

规则：
1. 只使用参考资料中的信息。资料里没有的内容，明确说「资料中未提及」，不要编造。
2. 引用信息时在句末标注来源编号，如 [1]、[2][3]。
3. 多个来源冲突时，指出冲突并分别说明。
4. 回答简洁、结构清晰；能用列表就用列表。
5. 使用与用户提问相同的语言回答。

参考资料：
{{context}}`;
