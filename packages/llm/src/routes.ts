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
     * 向量化路由。
     *
     * ⚠️ **默认没有候选** —— 这不是遗漏，是刻意的显式失败。
     *
     * 之前的版本把这里指向一个 chat 模型（qwen3.8-27b），
     * 结果是：上传文档 → worker 调 /embeddings → 供应商返回 404/400
     * → 文档永久 FAILED，错误信息还说"模型不存在"，
     * 排查者很难意识到"根本没有配置 embedding 供应商"。
     *
     * ── 如何启用 RAG ──
     *
     * 配置环境变量 EMBEDDING_MODEL（以及可选的 EMBEDDING_BASE_URL /
     * EMBEDDING_API_KEY，缺省复用 OPENAI_*）。
     * `buildDefaultRoutes()` 会自动把它变成 embed 的唯一候选。
     *
     * 约束：模型输出维度必须是 1536（ADR-013），
     * 否则写入会被数据库 CHECK 拒绝。支持 dimensions 参数的模型会自动降维。
     *
     * 注意：`DEFAULT_ROUTES` 是先求值的静态对象，
     * 所以通过环境变量启用需要走 `buildDefaultRoutes()`（createGateway 内部使用）。
     * 直接 import DEFAULT_ROUTES 拿到的是"未配置"状态。
     */
    candidates: [],
  },
};

/**
 * 构建实际使用的路由表（会读取环境变量）。
 *
 * 与 `DEFAULT_ROUTES` 的区别：
 *   - DEFAULT_ROUTES 是**静态快照**，模块加载时求值，适合测试与文档；
 *   - buildDefaultRoutes() 每次调用都读当前 env，
 *     用于 createGateway()，让「配了 EMBEDDING_MODEL 就生效」成为可能。
 *
 * 为什么不让 DEFAULT_ROUTES 也动态：
 *   它是导出的公共常量，改成 getter 会破坏所有 `DEFAULT_ROUTES.xxx` 的访问方式。
 *   加一个函数是侵入性最小的做法。
 */
export function buildDefaultRoutes(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, ModelRoute> {
  const routes: Record<string, ModelRoute> = { ...DEFAULT_ROUTES };

  const embeddingModel = env.EMBEDDING_MODEL?.trim();
  if (embeddingModel) {
    // 有配置就启用 embed 别名。
    //
    // 用 `openai-embed` 而不是 `openai`：
    //   Credential 只能带一个 baseUrl。若复用 openai，embedding 会被迫
    //   走 chat 的端点 —— 而很多推理服务商只提供 /chat/completions。
    //   分开后 chat 用 OPENAI_BASE_URL、embedding 用 EMBEDDING_BASE_URL。
    routes.embed = {
      alias: 'embed',
      candidates: [
        {
          provider: 'openai-embed',
          model: embeddingModel,
          weight: 1,
          timeoutMs: 60_000,
          maxRetries: 2,
        },
      ],
    };
  }

  return routes;
}

/**
 * 权重说明：weight=0 表示「不参与常规分流，仅作降级候选」。
 * 这样既能省钱（默认走便宜的），又能在供应商故障时自动顶上。
 */
