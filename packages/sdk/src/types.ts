/**
 * SDK 的对外类型。
 *
 * ── 为什么这些类型在 SDK 内**本地定义**，而不是从 @orbit/contracts re-export ──
 *
 *   SDK 要发布给外部使用，产物的 `.d.ts` 必须**自包含**。
 *   而 tarball 里 `@orbit/contracts` 声明为 `workspace:*`，
 *   外部 npm 无法解析（`EUNSUPPORTEDPROTOCOL`），消费方装不上它。
 *
 *   于是只要 d.ts 里出现 `from '@orbit/contracts'`，消费方的 tsc 就会
 *   `TS2307: Cannot find module` —— **TypeScript 用户完全拿不到类型**。
 *
 *   试过但无效的方案（都只影响 JS 产物，不改 d.ts 的 import 语句）：
 *     - `external: ['@orbit/contracts']`
 *     - `external: []` / `noExternal: ['@orbit/contracts']`
 *     - `dts: { resolve: true }`（需要额外安装 api-extractor，且会静默不产出 d.ts）
 *
 *   所以改为本地定义结构相同的类型。
 *   一致性由 `types-consistency.test.ts` 的类型级断言保证：
 *   如果 contracts 里加了字段而这里忘了同步，tsc 会直接报错。
 *
 * 运行时仍然**零依赖**：SDK 源码里对 contracts 的引用全是 `import type`，
 * 编译后完全擦除。
 */

/** 与 contracts 的 `Project` 结构一致 */
export interface Project {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: 'ACTIVE' | 'ARCHIVED';
  createdAt: string;
  updatedAt: string;
}

/** 与 contracts 的 `KnowledgeBase` 结构一致 */
export interface KnowledgeBase {
  id: string;
  name: string;
  description: string | null;
  embeddingModel: string;
  dimensions: number;
  chunkSize: number;
  chunkOverlap: number;
  documentCount?: number;
  chunkCount?: number;
  createdAt: string;
}

/** 与 contracts 的 `SseEvent` 结构一致（discriminated union） */
export type SseEvent =
  | { type: 'start'; runId: string; messageId: string; conversationId?: string }
  | { type: 'token'; delta: string }
  | {
      type: 'citations';
      citations: Array<{
        chunkId: string;
        documentId: string;
        documentName: string;
        page: number | null;
        score: number;
        snippet: string;
      }>;
    }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'error'; code: string; message: string }
  | { type: 'done' };

export interface DocumentDto {
  id: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number | null;
  status: 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED';
  errorMessage: string | null;
  pageCount: number | null;
  tokenCount: number | null;
  indexedAt: string | null;
  createdAt: string;
}

export interface UploadResult {
  documentId: string;
  /** true 表示内容重复（同知识库内 checksum 相同），未重新入库 */
  deduplicated: boolean;
  status: DocumentDto['status'];
}

export interface ListPage<T> {
  items: T[];
  /** 为 null 时已经读到最后一页 */
  nextCursor: string | null;
  total: number;
}

export interface ChatCitation {
  chunkId: string;
  documentId: string;
  documentName: string;
  page: number | null;
  score: number;
  snippet: string;
}

export interface ChatCommandResult {
  runId: string;
  conversationId: string;
  messageId: string;
  content: string;
  citations: ChatCitation[];
  usage: { inputTokens: number; outputTokens: number };
}

/**
 * 流式问答的句柄。
 *
 * 既可以被 `for await` 迭代（拿逐 token 事件），
 * 也暴露聚合字段（结束后直接读完整结果）。
 *
 * 注意：`text` / `citations` / `usage` 是**实时更新**的 getter，
 * 迭代过程中读会得到「目前为止」的值。
 */
export interface ChatStreamHandle extends AsyncIterable<SseEvent> {
  /** 目前为止累积的回答文本 */
  readonly text: string;
  /** 引用（citations 事件到达后即有值） */
  readonly citations: ChatCitation[];
  /** token 用量（usage 事件到达后才有值） */
  readonly usage: { inputTokens: number; outputTokens: number } | null;
  readonly runId: string;
  /** `start` 到达后可用于续接会话。旧版服务可能省略。 */
  readonly conversationId?: string;
  /** 流是否已结束（正常或异常） */
  readonly finished: boolean;
  /** 服务端失败或连接中断时的错误信息；正常结束和主动取消为 null */
  readonly error: string | null;
}

export interface CreateKnowledgeBaseInput {
  projectId: string;
  name: string;
  description?: string;
  embeddingModel?: string;
}

/** 便捷判断：是否为「需要人工处理」的错误（而非重试即可） */
export const RETRYABLE_CODES = new Set(['RATE_LIMITED', 'SERVICE_UNAVAILABLE', 'INTERNAL_ERROR']);

/** 便捷判断：配额类错误（应引导用户升级/充值，而不是重试） */
export const QUOTA_CODES = new Set(['QUOTA_EXCEEDED', 'PAYLOAD_TOO_LARGE']);
