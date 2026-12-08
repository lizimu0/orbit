/**
 * @orbit/sdk —— TypeScript SDK。
 *
 * 设计目标：
 *   1. **零运行时依赖**（除了类型层的 @orbit/contracts）；
 *   2. **完全类型安全**：所有请求/响应类型与后端共用同一份 Zod schema；
 *   3. **流式开箱即用**：SSE 解析、聚合、中止都已封装；
 *   4. **可预测的重试**：只对幂等错误重试，遵循 Retry-After。
 *
 * 不做什么（有意为之）：
 *   - 不做本地缓存：缓存失效策略因业务而异，让调用方自己决定；
 *   - 不做请求去重/合并：那是调用方的业务语义；
 *   - 不内建日志实现：只提供 onDebug 钩子。
 */

export { type ChatStreamOptions, OrbitClient } from './client.js';
export { HttpClient, OrbitApiError, type OrbitClientOptions, OrbitNetworkError } from './http.js';
export { consumeSse, findBoundary, parseFrame } from './sse.js';
export {
  type ChatCitation,
  type ChatCommandResult,
  type ChatStreamHandle,
  type CreateKnowledgeBaseInput,
  type DocumentDto,
  type KnowledgeBase,
  type ListPage,
  type Project,
  QUOTA_CODES,
  RETRYABLE_CODES,
  type SseEvent,
  type UploadResult,
} from './types.js';
