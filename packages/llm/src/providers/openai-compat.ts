/**
 * [OI] Chat Completions 协议驱动。
 *
 * 覆盖范围：官方接口、Azure、DeepSeek、DashScope（兼容模式）、Moonshot、
 * 以及本地 vLLM / Ollama 等一切实现了该协议的推理服务。
 *
 * 只依赖全局 fetch（Node 18+），不引入 SDK——SDK 会把版本锁定绑死在供应商发版节奏上，
 * 而我们只需要 3 个端点（chat/completions、embeddings、models）。
 */

import { estimateTokens } from '../pricing.js';
import {
  type ChatMessage,
  type CompletionRequest,
  type CompletionResult,
  type EmbeddingRequest,
  type EmbeddingResult,
  type Provider,
  ProviderError,
  type ProviderKind,
  type StreamChunk,
  type ToolCall,
} from '../types.js';
import { findSseBoundary, flushSseRemainder } from './sse.js';

export interface OpenAiCompatConfig {
  kind: ProviderKind;
  /** 例如 https://api.openai.com/v1；Azure 需要带 api-version 查询参数 */
  baseUrl: string;
  apiKey: string;
  /** 日志里用来区分平台密钥 / 租户 BYO */
  credentialLabel: string;
  /** Azure 需要把 key 放 api-key 头而非 Bearer */
  authHeader?: 'bearer' | 'api-key';
  /** 额外请求头，例如 Azure 的 api-key、OpenRouter 的 HTTP-Referer */
  defaultHeaders?: Record<string, string>;
  /** 单次请求超时 */
  timeoutMs?: number;
  /** 该供应商是否支持 response_format: json_schema */
  supportsJsonSchema?: boolean;
}

interface OpenAiToolCallDelta {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiChunk {
  choices?: Array<{
    delta?: { content?: string | null; tool_calls?: OpenAiToolCallDelta[] };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

function toOpenAiContent(content: ChatMessage['content']): string | ContentPartPayload[] {
  if (typeof content === 'string') return content;
  return content.map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    return { type: 'image_url', image_url: { url: part.url } };
  });
}

type ContentPartPayload =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

function normalizeFinishReason(
  reason: string | null | undefined,
): CompletionResult['finishReason'] {
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'stop';
  }
}

/** 把 HTTP 错误归一化成带 retryable 的 ProviderError */
function mapHttpError(status: number, body: string, kind: ProviderKind): ProviderError {
  const snippet = body.slice(0, 500);
  const retryAfter = undefined;
  if (status === 401 || status === 403) {
    return new ProviderError({
      message: `供应商鉴权失败 (${status}): ${snippet}`,
      kind: 'auth',
      provider: kind,
      retryable: false,
      statusCode: status,
    });
  }
  if (status === 429) {
    return new ProviderError({
      message: `供应商限流 (429): ${snippet}`,
      kind: 'rate_limit',
      provider: kind,
      retryable: true,
      statusCode: status,
      ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
    });
  }
  if (status === 400 && /context_length|too many tokens|maximum context/i.test(snippet)) {
    return new ProviderError({
      message: `超出上下文长度: ${snippet}`,
      kind: 'context_length',
      provider: kind,
      retryable: false,
      statusCode: status,
    });
  }
  if (status === 400) {
    return new ProviderError({
      message: `请求非法 (400): ${snippet}`,
      kind: 'invalid_request',
      provider: kind,
      retryable: false,
      statusCode: status,
    });
  }
  if (status === 503 || status === 529) {
    return new ProviderError({
      message: `供应商过载 (${status}): ${snippet}`,
      kind: 'overloaded',
      provider: kind,
      retryable: true,
      statusCode: status,
    });
  }
  if (status >= 500) {
    return new ProviderError({
      message: `供应商服务端错误 (${status}): ${snippet}`,
      kind: 'server',
      provider: kind,
      retryable: true,
      statusCode: status,
    });
  }
  return new ProviderError({
    message: `供应商返回异常 (${status}): ${snippet}`,
    kind: 'unknown',
    provider: kind,
    retryable: false,
    statusCode: status,
  });
}

/**
 * 把一个 SSE chunk 转成要发出的增量（可能为空）。
 *
 * `pendingToolCalls` 由调用方持有：工具调用的 id/name 通常只在第一帧给出，
 * 后续帧只有 arguments 片段，需要跨帧累计。
 */
function* processOpenAiChunk(
  chunk: OpenAiChunk,
  pendingToolCalls: Map<number, { id: string; name: string; args: string }>,
): Generator<StreamChunk> {
  /**
   * ⚠️ 流内错误必须抛出（P1-9）。
   *
   * 部分供应商（Azure、某些兼容层）会在流中途返回
   * `{"error": {"message": "..."}}` 而不是 HTTP 错误码。
   * 早期直接忽略：客户端看到"回答提前结束"，没有任何错误信息，
   * 排查时只能怀疑网络。
   */
  const streamError = (chunk as { error?: { message?: string; type?: string } }).error;
  if (streamError) {
    throw new ProviderError({
      message: streamError.message ?? '供应商在流中返回错误',
      kind: 'server',
      provider: 'openai-compat',
      retryable: false,
    });
  }

  const delta = chunk.choices?.[0]?.delta;
  if (delta?.content) {
    yield { type: 'text', delta: delta.content };
  }
  for (const tc of delta?.tool_calls ?? []) {
    const slot = pendingToolCalls.get(tc.index) ?? { id: '', name: '', args: '' };
    if (tc.id) slot.id = tc.id;
    if (tc.function?.name) slot.name = tc.function.name;
    if (tc.function?.arguments) slot.args += tc.function.arguments;
    pendingToolCalls.set(tc.index, slot);
    yield {
      type: 'tool_call',
      index: tc.index,
      ...(tc.id ? { id: tc.id } : {}),
      ...(tc.function?.name ? { name: tc.function.name } : {}),
      ...(tc.function?.arguments ? { argumentsDelta: tc.function.arguments } : {}),
    };
  }
  // finish_reason 在这一帧里出现时收尾
  const finish = chunk.choices?.[0]?.finish_reason;
  if (finish) {
    yield { type: 'finish', reason: normalizeFinishReason(finish) };
  }
  if (chunk.usage) {
    yield {
      type: 'usage',
      usage: {
        inputTokens: chunk.usage.prompt_tokens ?? 0,
        outputTokens: chunk.usage.completion_tokens ?? 0,
        ...(chunk.usage.prompt_tokens_details?.cached_tokens !== undefined
          ? { cachedInputTokens: chunk.usage.prompt_tokens_details.cached_tokens }
          : {}),
      },
    };
  }
}

export class OpenAiCompatProvider implements Provider {
  readonly kind: ProviderKind;
  readonly credentialLabel: string;
  private readonly config: OpenAiCompatConfig;

  constructor(config: OpenAiCompatConfig) {
    this.config = config;
    this.kind = config.kind;
    this.credentialLabel = config.credentialLabel;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(this.config.defaultHeaders ?? {}),
    };
    if (this.config.authHeader === 'api-key') {
      headers['api-key'] = this.config.apiKey;
    } else {
      headers.authorization = `Bearer ${this.config.apiKey}`;
    }
    return headers;
  }

  private async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}${path}`;
    const timeout = AbortSignal.timeout(this.config.timeoutMs ?? 60_000);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: composed,
      });
    } catch (error) {
      /**
       * ⚠️ 必须区分「用户取消」与「超时」（P1-9）。
       *
       *   两种错误的 name 不同：
       *     - 调用方 abort（用户点了停止 / 组件卸载）→ `AbortError`
       *     - AbortSignal.timeout() 触发      → `TimeoutError`（Node 18+）
       *
       *   早期只判 `AbortError`，然后把 **retryable 一律设为 true**：
       *     - 用户主动取消 → 网关仍然重试 + 降级，白白消耗算力与配额
       *     - 超时         → 归为 'timeout'，可重试（这个是对的）
       *
       *   现在：
       *     用户取消 → retryable: false（尊重意图，重试没有意义）
       *     超时     → retryable: true （换个候选/重试确实可能成功）
       */
      const errorName = error instanceof Error ? error.name : '';
      const isTimeout = errorName === 'TimeoutError';
      const isAbort = errorName === 'AbortError';
      throw new ProviderError({
        message: isTimeout ? '请求超时' : isAbort ? '请求被取消' : `网络错误: ${String(error)}`,
        kind: isTimeout ? 'timeout' : isAbort ? 'cancelled' : 'network',
        provider: this.kind,
        // 用户取消不可重试；超时与网络错误可以
        retryable: !isAbort,
        cause: error,
      });
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw mapHttpError(response.status, text, this.kind);
    }
    return (await response.json()) as T;
  }

  private buildBody(request: CompletionRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map((m) => {
        const base: Record<string, unknown> = { role: m.role, content: toOpenAiContent(m.content) };
        if (m.toolCallId) base.tool_call_id = m.toolCallId;
        if (m.name) base.name = m.name;
        return base;
      }),
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.stop) body.stop = request.stop;
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      body.tool_choice =
        typeof request.toolChoice === 'object'
          ? { type: 'function', function: { name: request.toolChoice.name } }
          : (request.toolChoice ?? 'auto');
    }
    if (request.responseSchema && this.config.supportsJsonSchema !== false) {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: 'result', schema: request.responseSchema, strict: true },
      };
    }
    if (request.extra) Object.assign(body, request.extra);
    return body;
  }

  async complete(request: CompletionRequest, signal?: AbortSignal): Promise<CompletionResult> {
    const payload = await this.post<{
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    }>('/chat/completions', this.buildBody(request), signal);

    const choice = payload.choices?.[0];
    const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((tc) => {
      let parsed: Record<string, unknown> | string = tc.function.arguments;
      try {
        parsed = JSON.parse(tc.function.arguments) as Record<string, unknown>;
      } catch {
        // 模型偶尔返回非法 JSON，保留原始串交给上层修复/重试
      }
      return { id: tc.id, name: tc.function.name, arguments: parsed };
    });

    const text = choice?.message?.content ?? '';
    const usage = {
      inputTokens: payload.usage?.prompt_tokens ?? estimateTokens(JSON.stringify(request.messages)),
      outputTokens: payload.usage?.completion_tokens ?? estimateTokens(text),
      ...(payload.usage?.prompt_tokens_details?.cached_tokens !== undefined
        ? { cachedInputTokens: payload.usage.prompt_tokens_details.cached_tokens }
        : {}),
    };

    return {
      model: payload.model ?? request.model,
      text,
      toolCalls,
      finishReason: normalizeFinishReason(choice?.finish_reason),
      usage,
      raw: payload,
    };
  }

  async *stream(request: CompletionRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const timeout = AbortSignal.timeout(this.config.timeoutMs ?? 180_000);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;

    const response = await fetch(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        ...this.buildBody(request),
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: composed,
    }).catch((error: unknown) => {
      throw new ProviderError({
        message: `流式请求失败: ${String(error)}`,
        kind: 'network',
        provider: this.kind,
        retryable: true,
        cause: error,
      });
    });

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      throw mapHttpError(response.status, text, this.kind);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pendingToolCalls = new Map<number, { id: string; name: string; args: string }>();

    /**
     * 解析一帧 SSE 文本，返回要发出的增量（可能为空）。
     *
     * 抽成函数是为了让**主循环**与**EOF 残留帧**共用同一套逻辑。
     */
    const parseFrame = function* (rawEvent: string): Generator<StreamChunk> {
      for (const line of rawEvent.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;

        let chunk: OpenAiChunk;
        try {
          chunk = JSON.parse(data) as OpenAiChunk;
        } catch {
          continue;
        }

        yield* processOpenAiChunk(chunk, pendingToolCalls);
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        /**
         * ⚠️ 分隔符可能是 `\n\n` 也可能是 `\r\n\r\n`（P1-9）。
         *
         * Azure API Management / AWS ALB / Cloudflare / FastAPI 的
         * StreamingResponse 常把行尾改成 CRLF。
         * 只找 `\n\n` 会一直缓冲到 EOF，然后**静默丢弃全部内容** ——
         * 客户端看到空回答，状态码却是 200，日志里没有任何错误。
         *
         * 这是最难排查的一类故障，所以统一用 findSseBoundary 处理。
         */
        let boundary = findSseBoundary(buffer);
        while (boundary) {
          const rawEvent = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.length);
          boundary = findSseBoundary(buffer);

          yield* parseFrame(rawEvent);
        }
      }

      /**
       * ⚠️ EOF 时必须处理残留缓冲区。
       *
       * 有些代理不补最后一帧的空行，分隔符永远等不到 ——
       * 剩余内容（往往含 finish_reason / usage）会被静默丢弃。
       */
      const remainder = flushSseRemainder(buffer);
      if (remainder) {
        yield* parseFrame(remainder);
      }
      buffer = '';
    } finally {
      // 提前退出（调用方 break）时释放流，否则服务端会继续生成并计费
      await reader.cancel().catch(() => undefined);
    }
  }

  async embed(request: EmbeddingRequest, signal?: AbortSignal): Promise<EmbeddingResult> {
    const body: Record<string, unknown> = { model: request.model, input: request.input };
    if (request.dimensions) body.dimensions = request.dimensions;

    const payload = await this.post<{
      model?: string;
      data?: Array<{ embedding: number[]; index: number }>;
      usage?: { prompt_tokens?: number; total_tokens?: number };
    }>('/embeddings', body, signal);

    const data = [...(payload.data ?? [])].sort((a, b) => a.index - b.index);
    if (data.length !== request.input.length) {
      throw new ProviderError({
        message: `嵌入返回数量不匹配：期望 ${request.input.length}，实际 ${data.length}`,
        kind: 'server',
        provider: this.kind,
        retryable: false,
      });
    }

    return {
      model: payload.model ?? request.model,
      embeddings: data.map((d) => d.embedding),
      usage: {
        inputTokens:
          payload.usage?.prompt_tokens ??
          request.input.reduce((sum, text) => sum + estimateTokens(text), 0),
      },
    };
  }

  async ping(signal?: AbortSignal): Promise<boolean> {
    try {
      await this.post('/embeddings', { model: 'text-embedding-3-small', input: ['ping'] }, signal);
      return true;
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'auth') return false;
      // 模型不存在也算连通（鉴权通过、网络通）
      if (error instanceof ProviderError && error.kind === 'invalid_request') return true;
      return false;
    }
  }
}
