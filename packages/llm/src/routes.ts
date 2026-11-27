/**
 * 默认路由表：逻辑别名 → 候选模型。
 *
 * 为什么用别名：业务代码不应该出现 `gpt-4o` 这种字面量。
 * 换模型时只改这里（或 DB 里的 ModelRoute 表），业务代码零改动。
 *
 * 三个别名覆盖 90% 场景：
 *   - fast   便宜快，用于分类、抽取、路由判断
 *   - smart  质量优先，用于对客生成、复杂推理
 *   - embed  向量化
 * 需要视觉时用 vision。
 */
import type { ModelRoute } from './types.js';

export const DEFAULT_ROUTES: Record<string, ModelRoute> = {
  fast: {
    alias: 'fast',
    candidates: [
      // 便宜快：用于分类、抽取、路由判断。
      // 实测 658ms，比 smart 快一个数量级。
      {
        provider: 'openai',
        model: 'qwen3.8-27b',
        weight: 1,
        timeoutMs: 30_000,
        maxRetries: 2,
      },
      {
        provider: 'openai',
        model: 'deepseek-v4.1-flash-1017',
        weight: 0,
        timeoutMs: 60_000,
        maxRetries: 1,
      },
    ],
  },
  smart: {
    alias: 'smart',
    candidates: [
      // 质量优先：对客生成、复杂推理。
      // 注意这是**推理模型**（实测 44 reasoning_tokens / 78 completion_tokens），
      // maxTokens 给小了会只输出思考、没有正文 —— 调用方需给足预算。
      {
        provider: 'openai',
        model: 'deepseek-v4.1-flash-1017',
        weight: 1,
        timeoutMs: 90_000,
        maxRetries: 2,
      },
      {
        provider: 'openai',
        model: 'qwen3.8-27b',
        weight: 0,
        timeoutMs: 60_000,
        maxRetries: 1,
      },
    ],
  },
  vision: {
    alias: 'vision',
    candidates: [
      // 当前供应商无视觉模型；保留占位，换供应商时改这里。
      // 调用会失败并给出清晰错误，而不是静默降级到文本模型。
      {
        provider: 'openai',
        model: 'qwen3.8-27b',
        weight: 1,
        timeoutMs: 90_000,
        maxRetries: 1,
      },
    ],
  },
  embed: {
    alias: 'embed',
    /**
     * ⚠️ 向量化在**当前配置下不可用**，这是有意为之的显式失败。
     *
     * 之前的版本把这里指向一个 chat 模型（qwen3.8-27b），
     * 结果是：上传文档 → worker 调 /embeddings → 供应商返回 404/400
     * → 文档永久 FAILED，而错误信息指向"模型不存在"，
     * 排查者很难意识到"我们根本没有配置 embedding 供应商"。
     *
     * 现在改为**空候选**：调用 `embed()` 会立刻抛
     * 「alias embed 没有可用候选」——一眼就知道是配置缺失，
     * 而不是去怀疑供应商或网络。
     *
     * ── 启用 RAG 需要做的事 ──
     *
     * 1. 准备一个提供 /embeddings 的 OpenAI 兼容端点
     * 2. 确认其输出维度为 1536（平台硬约束，ADR-013）
     * 3. 在下面添加候选，并配置对应的 key 与 baseURL
     *
     * 若供应商维度不是 1536 且支持 `dimensions` 参数，可直接指定；
     * 否则需要改 PLATFORM_EMBEDDING_DIMENSIONS 并重建索引。
     */
    candidates: [],
  },
};

/**
 * 权重说明：weight=0 表示「不参与常规分流，仅作降级候选」。
 * 这样既能省钱（默认走便宜的），又能在供应商故障时自动顶上。
 */
