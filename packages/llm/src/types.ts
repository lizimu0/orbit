/**
 * 模型网关的类型契约。
 *
 * 设计原则：
 *   1. 业务代码永远只认识「逻辑别名」（fast / smart / vision），不认识具体供应商；
 *   2. 所有供应商驱动实现同一个 `Provider` 接口，差异在驱动内部消化；
 *   3. 用量（tokens / 成本）由网关统一核算，不依赖供应商返回的字段是否可信。
 */

export type ProviderKind =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'deepseek'
  | 'dashscope'
  | 'moonshot'
  | 'openai-compat'
  /**
   * 专用于向量化的 OpenAI 兼容端点。
   *
   * 为什么要单独一个 kind 而不是复用 'openai'：
   *   Credential 只能带一个 baseUrl，而 chat 与 embedding 常常来自
   *   不同供应商（很多推理服务商只提供 /chat/completions）。
   *   分成两个 kind 后，chat 用 OPENAI_BASE_URL、embedding 用
   *   EMBEDDING_BASE_URL，互不干扰。
   */
  | 'openai-embed'
  | 'azure-openai';

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ImagePart {
  type: 'image';
  /** data URL 或公网可访问的 URL */
  url: string;
  mimeType?: string;
}

export type ContentPart = TextPart | ImagePart;

export interface ChatMessage {
  role: MessageRole;
  /** 纯文本消息直接用 string；多模态用 ContentPart[] */
  content: string | ContentPart[];
  /** role=tool 时必填：对应的工具调用 id */
  toolCallId?: string;
  name?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema，给模型看的入参结构 */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** 已解析的 JSON 参数；解析失败时为原始字符串 */
  arguments: Record<string, unknown> | string;
}

export interface CompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  stop?: string[];
  tools?: ToolDefinition[];
  /** 强制调用某个工具 */
  toolChoice?: 'auto' | 'none' | { name: string };
  /** 结构化输出：要求模型按此 JSON Schema 返回 */
  responseSchema?: Record<string, unknown>;
  /** 透传给供应商的额外参数（谨慎使用） */
  extra?: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** 命中提示词缓存的 token 数（Anthropic / OpenAI 都支持） */
  cachedInputTokens?: number;
}

export interface CompletionResult {
  /** 供应商实际返回的模型标识（可能带日期后缀） */
  model: string;
  text: string;
  toolCalls: ToolCall[];
  finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';
  usage: TokenUsage;
  /** 供应商原始响应，排障用；不要持久化全文 */
  raw?: unknown;
}

export interface EmbeddingRequest {
  model: string;
  input: string[];
  /** 部分供应商支持降低维度（OpenAI text-embedding-3-*） */
  dimensions?: number;
}

export interface EmbeddingResult {
  model: string;
  embeddings: number[][];
  usage: { inputTokens: number };
}

/** 流式增量 */
export type StreamChunk =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: CompletionResult['finishReason'] };

/**
 * 供应商驱动接口。
 *
 * 实现方注意：
 *   - 必须把供应商错误归一化为 `ProviderError`，带上 `retryable` 标记；
 *   - 必须如实返回 usage；供应商没给就本地估算并标记 `estimated: true`。
 */
export interface Provider {
  readonly kind: ProviderKind;
  /** 该驱动实例绑定的凭据来源（平台密钥 or 租户 BYO），仅用于日志 */
  readonly credentialLabel: string;

  complete(request: CompletionRequest, signal?: AbortSignal): Promise<CompletionResult>;
  stream(request: CompletionRequest, signal?: AbortSignal): AsyncIterable<StreamChunk>;
  embed(request: EmbeddingRequest, signal?: AbortSignal): Promise<EmbeddingResult>;
  /** 健康检查：发一个最小请求，验证密钥与网络 */
  ping(signal?: AbortSignal): Promise<boolean>;
}

export type ProviderErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'timeout'
  /**
   * 调用方主动取消（用户点停止 / 组件卸载）。
   *
   * 与 'timeout' 区分的原因：取消**不可重试**（重试违背用户意图、
   * 白消耗算力与配额），而超时通常可以。
   * 早期两者混用同一个 kind 且都标 retryable: true。
   */
  | 'cancelled'
  | 'overloaded'
  | 'invalid_request'
  | 'context_length'
  | 'content_filter'
  | 'server'
  | 'network'
  | 'unknown';

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly provider: ProviderKind;
  readonly retryAfterMs?: number;

  constructor(params: {
    message: string;
    kind: ProviderErrorKind;
    provider: ProviderKind;
    retryable: boolean;
    statusCode?: number;
    retryAfterMs?: number;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = 'ProviderError';
    this.kind = params.kind;
    this.provider = params.provider;
    this.retryable = params.retryable;
    this.statusCode = params.statusCode;
    this.retryAfterMs = params.retryAfterMs;
  }
}

// =============================================================================
// 路由
// =============================================================================

/** 一个候选：某个供应商的某个具体模型 */
export interface RouteCandidate {
  provider: ProviderKind;
  model: string;
  /** 采样权重，用于灰度分流；默认 1 */
  weight?: number;
  /** 单次调用超时，毫秒 */
  timeoutMs?: number;
  /** 该候选最多重试几次（不含首次） */
  maxRetries?: number;
  /** 覆盖请求参数，例如给某模型强制 temperature */
  overrides?: Partial<Pick<CompletionRequest, 'temperature' | 'maxTokens' | 'topP'>>;
}

/** 逻辑别名 → 有序候选列表（前面的失败才降级到后面） */
export interface ModelRoute {
  alias: string;
  candidates: RouteCandidate[];
}

export interface GatewayOptions {
  /** 逻辑别名到候选的映射；运行时可由 DB 的 ModelRoute 表覆盖 */
  routes: Record<string, ModelRoute>;
  /** 供应商驱动工厂：按 kind 返回驱动实例（含租户 BYO 凭据解析）。允许异步，便于查 DB 解密凭据。 */
  resolveProvider: (kind: ProviderKind) => Provider | Promise<Provider>;
  /** 价格查询：返回 USD / 1M tokens */
  priceFor?: (
    provider: ProviderKind,
    model: string,
  ) => Promise<ModelPricing | null> | ModelPricing | null;
  /** 可观测钩子 */
  onCall?: (event: CallTelemetry) => void;
  /** 单次调用总超时（含重试），默认 120s */
  defaultTimeoutMs?: number;
  /** 是否启用「候选间降级」，默认 true */
  fallbackEnabled?: boolean;
}

/**
 * 价格信息。
 *
 * 各字段可选是有意设计：嵌入模型只有 `embeddingPerMtok`，对话模型才有 input/output。
 * **不要**用 0 表示「不适用」——0 的语义是「免费」，会让成本核算与对账混淆。
 */
export interface ModelPricing {
  /** USD / 1M input tokens；嵌入模型无此字段 */
  inputPerMtok?: number;
  /** USD / 1M output tokens */
  outputPerMtok?: number;
  /** 命中提示词缓存的输入 token 单价 */
  cachedPerMtok?: number;
  /** USD / 1M embedding tokens */
  embeddingPerMtok?: number;
}

export interface CallTelemetry {
  alias: string;
  provider: ProviderKind;
  model: string;
  attempt: number;
  latencyMs: number;
  usage?: TokenUsage;
  costUsd?: number;
  error?: { kind: ProviderErrorKind; message: string };
  streamed: boolean;
}

export interface GatewayCompletion extends CompletionResult {
  /** 实际命中的逻辑别名 */
  alias: string;
  provider: ProviderKind;
  /**
   * 凭据来源标识（`platform:*` 或 `tenant:*`）。
   * 账单据此决定是否收模型费 —— BYO 由客户直接付给供应商，平台不该再收一遍。
   */
  credentialLabel: string;
  /** 成本（USD），无价格表时为 0 */
  costUsd: number;
  /** 第几次尝试成功（从 1 开始） */
  attempts: number;
  latencyMs: number;
}

/** 网关对外接口 —— 业务层唯一应该依赖的东西 */
export interface LlmGateway {
  complete(
    alias: string,
    request: Omit<CompletionRequest, 'model'>,
    signal?: AbortSignal,
  ): Promise<GatewayCompletion>;
  stream(
    alias: string,
    request: Omit<CompletionRequest, 'model'>,
    signal?: AbortSignal,
  ): AsyncIterable<
    StreamChunk & {
      alias: string;
      provider: ProviderKind;
      model: string;
      /**
       * 凭据来源标识。计费必须据此区分 BYO 与平台承担——
       * 流式路径也要带，否则账单会把 BYO 调用按平台收费。
       */
      credentialLabel: string;
    }
  >;
  embed(
    alias: string,
    input: string[],
    options?: { signal?: AbortSignal; dimensions?: number },
  ): Promise<
    EmbeddingResult & {
      /** 路由实际命中的供应商，供分批入库校验向量空间及选择价目。 */
      provider: ProviderKind;
      costUsd: number;
      /**
       * 这次调用是否**真的**按价目表核算过。
       *
       * 价格表没有该 embedding 模型时 `costUsd` 也是 0 —— 与"模型免费"
       * 无法区分。计费侧必须据此决定 `usage_events.metadata.priced`，
       * 否则配置缺失会被伪装成零成本（P2-2）。
       */
      priced: boolean;
    }
  >;
  /** 列出可用别名，给前端做模型选择器 */
  listAliases(): string[];
}
