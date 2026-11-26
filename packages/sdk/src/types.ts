import type { KnowledgeBase, Project, SseEvent } from '@orbit/contracts';

/**
 * SDK 的对外类型。
 *
 * 大部分直接复用 @orbit/contracts 的推断结果；
 * 这里只定义 contracts 里没有的「SDK 特有形态」
 * （流句柄、上传结果、命令结果）。
 */

export type { KnowledgeBase, Project, SseEvent };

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
  /** 流是否已结束（正常或异常） */
  readonly finished: boolean;
  /** 非致命错误信息；正常结束为 null */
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
