/**
 * @orbit/llm —— 模型网关。
 *
 * 对外只暴露三类东西：
 *   1. 类型契约（Provider / LlmGateway / ChatMessage / ...）
 *   2. `createGateway()` 工厂
 *   3. 路由与定价的默认值
 */

export { DefaultLlmGateway } from './gateway.js';
export {
  // 定价结论：branded 类型，必须经工厂函数产生（防止漏算定价）
  completionPricingVerdict,
  computeCompletionCost,
  computeEmbeddingCost,
  DEFAULT_PRICES,
  embeddingPricingVerdict,
  estimateTokens,
  isEmbeddingPriced,
  type PriceTable,
  type PricingVerdict,
  priceKey,
  roundUsd,
} from './pricing.js';
export { AnthropicProvider } from './providers/anthropic.js';
export {
  type Credential,
  type CredentialResolver,
  createProvider,
  envCredentialResolver,
  layeredCredentialResolver,
} from './providers/index.js';
export { OpenAiCompatProvider } from './providers/openai-compat.js';
export { findSseBoundary, flushSseRemainder, type SseBoundary } from './providers/sse.js';
export { DEFAULT_ROUTES } from './routes.js';
export type {
  CallTelemetry,
  ChatMessage,
  CompletionRequest,
  CompletionResult,
  ContentPart,
  EmbeddingRequest,
  EmbeddingResult,
  GatewayCompletion,
  GatewayOptions,
  ImagePart,
  LlmGateway,
  MessageRole,
  ModelPricing,
  ModelRoute,
  Provider,
  ProviderErrorKind,
  ProviderKind,
  RouteCandidate,
  StreamChunk,
  TextPart,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from './types.js';
export { ProviderError } from './types.js';

import { DefaultLlmGateway } from './gateway.js';
import {
  type CredentialResolver,
  createProvider,
  envCredentialResolver,
} from './providers/index.js';
import { buildDefaultRoutes } from './routes.js';
import type { GatewayOptions, LlmGateway } from './types.js';

export interface CreateGatewayOptions {
  /** 凭据解析；默认从环境变量读平台密钥 */
  resolveCredential?: CredentialResolver;
  /** 覆盖默认路由 */
  routes?: GatewayOptions['routes'];
  priceFor?: GatewayOptions['priceFor'];
  onCall?: GatewayOptions['onCall'];
  defaultTimeoutMs?: number;
  fallbackEnabled?: boolean;
}

/**
 * 创建网关实例。
 *
 * 典型用法（API 进程内）：
 * ```ts
 * const gateway = createGateway({
 *   resolveCredential: layeredCredentialResolver(tenantByoResolver, envCredentialResolver()),
 *   priceFor: async (provider, model) => pricingRepo.lookup(provider, model),
 * });
 * const result = await gateway.complete('smart', { messages });
 * ```
 */
export function createGateway(options: CreateGatewayOptions = {}): LlmGateway {
  const credentialResolver = options.resolveCredential ?? envCredentialResolver();

  return new DefaultLlmGateway({
    // 用 buildDefaultRoutes 而不是静态的 DEFAULT_ROUTES：
    // 前者会读 EMBEDDING_MODEL 等环境变量，让「配置了就生效」成为可能。
    routes: options.routes ?? buildDefaultRoutes(),
    resolveProvider: async (kind) => {
      const credential = await credentialResolver(kind);
      if (!credential) {
        throw new Error(
          `供应商 ${kind} 没有可用凭据。请配置平台环境变量，或在租户设置里添加 BYO 密钥。`,
        );
      }
      return createProvider(kind, credential);
    },
    ...(options.priceFor ? { priceFor: options.priceFor } : {}),
    ...(options.onCall ? { onCall: options.onCall } : {}),
    ...(options.defaultTimeoutMs !== undefined
      ? { defaultTimeoutMs: options.defaultTimeoutMs }
      : {}),
    ...(options.fallbackEnabled !== undefined ? { fallbackEnabled: options.fallbackEnabled } : {}),
  });
}
