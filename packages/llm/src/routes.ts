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
    candidates: [
      // ⚠️ 当前供应商（intern-ai discovery）**没有 embedding 端点**，
      //    此配置无法工作。启用 RAG 需要满足以下之一：
      //      1. 换用提供 embedding 的供应商
      //      2. 本地部署 embedding（如 Ollama + bge-m3，需注意 1536 维约束）
      //
      //    平台向量列固定 vector(1536)（ADR-013），
      //    换模型前必须确认其输出维度。
      {
        provider: 'openai',
        model: 'qwen3.8-27b',
        weight: 1,
        timeoutMs: 60_000,
        maxRetries: 1,
      },
    ],
  },
};

/**
 * 权重说明：weight=0 表示「不参与常规分流，仅作降级候选」。
 * 这样既能省钱（默认走便宜的），又能在供应商故障时自动顶上。
 */
