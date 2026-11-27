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
      // 便宜快：用于分类、抽取、路由判断
      {
        provider: 'openai',
        model: 'Qwen/Qwen3.8-Flash',
        weight: 1,
        timeoutMs: 30_000,
        maxRetries: 2,
      },
      {
        provider: 'openai',
        model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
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
      // 注意这是**推理模型**（会产生 reasoning_tokens），
      // maxTokens 给小了会只输出思考、没有正文 —— 调用方需给足预算。
      {
        provider: 'openai',
        model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
        weight: 1,
        timeoutMs: 90_000,
        maxRetries: 2,
      },
      {
        provider: 'openai',
        model: 'Qwen/Qwen3.8-Flash',
        weight: 0,
        timeoutMs: 60_000,
        maxRetries: 1,
      },
    ],
  },
  vision: {
    alias: 'vision',
    candidates: [
      {
        provider: 'openai',
        model: 'Qwen/Qwen3-VL-30B-A3B-Instruct',
        weight: 1,
        timeoutMs: 90_000,
        maxRetries: 1,
      },
    ],
  },
  embed: {
    alias: 'embed',
    candidates: [
      // ⚠️ 平台向量维度固定 1536（ADR-013）。
      // 换 embedding 模型前必须确认其输出维度，否则写入会被 CHECK 约束拒绝。
      {
        provider: 'openai',
        model: 'Qwen/Qwen3-Embedding-0.6B',
        weight: 1,
        timeoutMs: 60_000,
        maxRetries: 2,
      },
    ],
  },
};

/**
 * 权重说明：weight=0 表示「不参与常规分流，仅作降级候选」。
 * 这样既能省钱（默认走便宜的），又能在供应商故障时自动顶上。
 */
