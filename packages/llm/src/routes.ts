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
      { provider: 'openai', model: 'gpt-4o-mini', weight: 1, timeoutMs: 30_000, maxRetries: 2 },
      { provider: 'deepseek', model: 'deepseek-chat', weight: 1, timeoutMs: 30_000, maxRetries: 1 },
      { provider: 'dashscope', model: 'qwen-max', weight: 0, timeoutMs: 30_000, maxRetries: 1 },
    ],
  },
  smart: {
    alias: 'smart',
    candidates: [
      { provider: 'openai', model: 'gpt-4o', weight: 1, timeoutMs: 90_000, maxRetries: 2 },
      {
        provider: 'anthropic',
        model: 'anthropic-flagship',
        weight: 1,
        timeoutMs: 90_000,
        maxRetries: 1,
      },
      { provider: 'deepseek', model: 'deepseek-chat', weight: 0, timeoutMs: 60_000, maxRetries: 1 },
    ],
  },
  vision: {
    alias: 'vision',
    candidates: [
      { provider: 'openai', model: 'gpt-4o', weight: 1, timeoutMs: 90_000, maxRetries: 1 },
      {
        provider: 'google',
        model: 'gemini-2.5-flash',
        weight: 1,
        timeoutMs: 60_000,
        maxRetries: 1,
      },
    ],
  },
  embed: {
    alias: 'embed',
    candidates: [
      {
        provider: 'openai',
        model: 'text-embedding-3-small',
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
