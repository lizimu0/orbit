/**
 * Anthropic Messages 协议驱动。
 *
 * 与 [OI] 协议的关键差异（都在这层消化掉，上层无感）：
 *   1. system 提示词是顶层字段，不能放在 messages 里；
 *   2. 图片是 base64/url 的 image block，不是 image_url；
 *   3. 工具调用是 content block 里的 tool_use / tool_result；
 *   4. 用量字段是 input_tokens / output_tokens / cache_read_input_tokens；
 *   5. 流式事件是 event: 类型化的事件流，不是统一 data 行。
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

export interface AnthropicConfig {
  baseUrl?: string;
  apiKey: string;
  credentialLabel: string;
  /** Anthropic 要求显式声明 API 版本 */
  apiVersion?: string;
  timeoutMs?: number;
}

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
    }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}

/** 把统一的 ChatMessage[] 拆成 system + anthropic messages */
function convertMessages(messages: ChatMessage[]): {
  system: string;
  messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const converted: AnthropicMessage[] = [];

  for (const message of messages) {
    if (message.role === 'system') {
      systemParts.push(
        typeof message.content === 'string'
          ? message.content
          : message.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n'),
      );
      continue;
    }

    if (message.role === 'tool') {
      // 工具结果必须挂在 user 消息里
      converted.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: message.toolCallId ?? '',
            content:
              typeof message.content === 'string'
                ? message.content
                : JSON.stringify(message.content),
          },
        ],
      });
      continue;
    }

    const blocks: AnthropicContentBlock[] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content.map((part) => {
            if (part.type === 'text') return { type: 'text', text: part.text };
            const dataUrl = part.url.startsWith('data:');
            if (dataUrl) {
              const [meta, data] = part.url.split(',');
              const mediaType = meta?.split(':')[1]?.split(';')[0] ?? 'image/png';
              return {
                type: 'image',
                source: { type: 'base64', media_type: mediaType, data: data ?? '' },
              };
            }
            return { type: 'image', source: { type: 'url', url: part.url } };
          });

    converted.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: blocks });
  }

  return { system: systemParts.join('\n\n'), messages: converted };
}

function normalizeStopReason(reason: string | null | undefined): CompletionResult['finishReason'] {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    default:
      return 'stop';
  }
}

function mapHttpError(status: number, body: string): ProviderError {
  const snippet = body.slice(0, 500);
  if (status === 401 || status === 403) {
    return new ProviderError({
      message: `鉴权失败: ${snippet}`,
      kind: 'auth',
      provider: 'anthropic',
      retryable: false,
      statusCode: status,
    });
  }
  if (status === 429) {
    return new ProviderError({
      message: `限流: ${snippet}`,
      kind: 'rate_limit',
      provider: 'anthropic',
      retryable: true,
      statusCode: status,
    });
  }
  if (status === 529 || status === 503) {
    return new ProviderError({
      message: `过载: ${snippet}`,
      kind: 'overloaded',
      provider: 'anthropic',
      retryable: true,
      statusCode: status,
    });
  }
  if (status === 400 && /prompt is too long|context/i.test(snippet)) {
    return new ProviderError({
      message: `超出上下文: ${snippet}`,
      kind: 'context_length',
      provider: 'anthropic',
      retryable: false,
      statusCode: status,
    });
  }
  if (status >= 500) {
    return new ProviderError({
      message: `服务端错误: ${snippet}`,
      kind: 'server',
      provider: 'anthropic',
      retryable: true,
      statusCode: status,
    });
  }
  return new ProviderError({
    message: `请求异常 (${status}): ${snippet}`,
    kind: 'invalid_request',
    provider: 'anthropic',
    retryable: false,
    statusCode: status,
  });
}

// ---------------------------------------------------------------------------
// 流式事件解析
// ---------------------------------------------------------------------------

type StreamEmitted =
  | { type: 'text'; delta: string }
  | {
      type: 'usage';
      usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
    }
  | { type: 'finish'; reason: ReturnType<typeof normalizeStopReason> };

/**
 * 流式过程中的用量累计状态。
 *
 * ⚠️ Anthropic 只在 **message_start** 事件里给 input_tokens，
 * 后面的 message_delta 只有 output_tokens。必须先捕获再在 delta 里引用，
 * 否则流式请求永久漏计全部输入 token（含 RAG 上下文，往往是最贵的部分）。
 * 非流式路径能拿到 usage，所以这个缺陷只在流式下存在，很容易漏测。
 */
interface StreamUsageState {
  inputTokens: number;
  cachedInputTokens?: number;
}

/** 处理单个 SSE 事件，返回要向上游发出的增量（可能为 null 表示忽略） */
function handleStreamEvent(
  eventName: string,
  parsed: Record<string, unknown>,
  usage: StreamUsageState,
): StreamEmitted | null {
  if (eventName === 'message_start') {
    // 输入 token 只在这里出现
    const messageUsage = (parsed.message as { usage?: Record<string, number> } | undefined)?.usage;
    if (typeof messageUsage?.input_tokens === 'number')
      usage.inputTokens = messageUsage.input_tokens;
    if (typeof messageUsage?.cache_read_input_tokens === 'number') {
      usage.cachedInputTokens = messageUsage.cache_read_input_tokens;
    }
    return null;
  }

  if (eventName === 'content_block_delta') {
    const delta = parsed.delta as { type?: string; text?: string } | undefined;
    if (delta?.type === 'text_delta' && delta.text) {
      return { type: 'text', delta: delta.text };
    }
    return null;
  }

  if (eventName === 'message_delta') {
    const deltaUsage = parsed.usage as { output_tokens?: number } | undefined;
    if (deltaUsage?.output_tokens !== undefined) {
      return {
        type: 'usage',
        usage: {
          inputTokens: usage.inputTokens,
          outputTokens: deltaUsage.output_tokens,
          ...(usage.cachedInputTokens !== undefined
            ? { cachedInputTokens: usage.cachedInputTokens }
            : {}),
        },
      };
    }
    const stop = (parsed.delta as { stop_reason?: string } | undefined)?.stop_reason;
    if (stop) return { type: 'finish', reason: normalizeStopReason(stop) };
    return null;
  }

  if (eventName === 'error') {
    const err = parsed.error as { message?: string } | undefined;
    throw new ProviderError({
      message: err?.message ?? 'Anthropic 流式错误',
      kind: 'server',
      provider: 'anthropic',
      retryable: true,
    });
  }

  return null;
}

export class AnthropicProvider implements Provider {
  readonly kind: ProviderKind = 'anthropic';
  readonly credentialLabel: string;
  private readonly config: Required<Pick<AnthropicConfig, 'baseUrl' | 'apiVersion' | 'timeoutMs'>> &
    AnthropicConfig;

  constructor(config: AnthropicConfig) {
    this.config = {
      ...config,
      baseUrl: config.baseUrl ?? 'https://api.anthropic.com/v1',
      apiVersion: config.apiVersion ?? '2023-06-01',
      timeoutMs: config.timeoutMs ?? 120_000,
    };
    this.credentialLabel = config.credentialLabel;
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-api-key': this.config.apiKey,
      'anthropic-version': this.config.apiVersion,
    };
  }

  private buildBody(request: CompletionRequest, stream: boolean): Record<string, unknown> {
    const { system, messages } = convertMessages(request.messages);
    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      max_tokens: request.maxTokens ?? 4096, // Anthropic 必填
      stream,
    };
    if (system) body.system = system;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.stop) body.stop_sequences = request.stop;
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
      if (request.toolChoice && request.toolChoice !== 'auto') {
        body.tool_choice =
          request.toolChoice === 'none'
            ? { type: 'none' }
            : { type: 'tool', name: request.toolChoice.name };
      }
    }
    if (request.extra) Object.assign(body, request.extra);
    return body;
  }

  async complete(request: CompletionRequest, signal?: AbortSignal): Promise<CompletionResult> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/messages`;
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(this.buildBody(request, false)),
        signal: composed,
      });
    } catch (error) {
      throw new ProviderError({
        message: `网络错误: ${String(error)}`,
        kind: 'network',
        provider: 'anthropic',
        retryable: true,
        cause: error,
      });
    }

    if (!response.ok) {
      throw mapHttpError(response.status, await response.text().catch(() => ''));
    }

    const payload = (await response.json()) as {
      model?: string;
      content?: AnthropicContentBlock[];
      stop_reason?: string | null;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };

    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of payload.content ?? []) {
      if (block.type === 'text') textParts.push(block.text);
      if (block.type === 'tool_use') {
        toolCalls.push({ id: block.id, name: block.name, arguments: block.input });
      }
    }

    return {
      model: payload.model ?? request.model,
      text: textParts.join(''),
      toolCalls,
      finishReason: normalizeStopReason(payload.stop_reason),
      usage: {
        inputTokens:
          payload.usage?.input_tokens ?? estimateTokens(JSON.stringify(request.messages)),
        outputTokens: payload.usage?.output_tokens ?? 0,
        ...(payload.usage?.cache_read_input_tokens !== undefined
          ? { cachedInputTokens: payload.usage.cache_read_input_tokens }
          : {}),
      },
      raw: payload,
    };
  }

  async *stream(request: CompletionRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/messages`;
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;

    const response = await fetch(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(this.buildBody(request, true)),
      signal: composed,
    }).catch((error: unknown) => {
      throw new ProviderError({
        message: `流式请求失败: ${String(error)}`,
        kind: 'network',
        provider: 'anthropic',
        retryable: true,
        cause: error,
      });
    });

    if (!response.ok || !response.body) {
      throw mapHttpError(response.status, await response.text().catch(() => ''));
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const usage: StreamUsageState = { inputTokens: 0 };

    /**
     * 解析一帧原始 SSE 文本，返回要向上游发出的增量（可能为空）。
     *
     * 抽成函数是为了让**主循环**与**EOF 残留帧**共用同一套解析逻辑：
     * 之前 EOF 那段是单独写的，容易与主循环行为漂移。
     */
    const parseFrame = (rawEvent: string): StreamEmitted | null => {
      let eventName = '';
      let dataLine = '';
      for (const line of rawEvent.split(/\r?\n/)) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        if (line.startsWith('data:')) dataLine = line.slice(5).trim();
      }
      if (!dataLine) return null;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(dataLine) as Record<string, unknown>;
      } catch {
        return null;
      }

      return handleStreamEvent(eventName, parsed, usage);
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        /**
         * ⚠️ 分隔符可能是 `\n\n` 也可能是 `\r\n\r\n`。
         *
         * Azure / ALB / Cloudflare / FastAPI 等中间层常把行尾改成 CRLF。
         * 只找 `\n\n` 会一直缓冲到 EOF，然后**静默丢弃全部内容** ——
         * 客户端看到空回答，却没有任何错误。
         */
        let boundary = findSseBoundary(buffer);
        while (boundary) {
          const rawEvent = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.length);
          boundary = findSseBoundary(buffer);

          const emitted = parseFrame(rawEvent);
          if (emitted) yield emitted;
        }
      }
    } finally {
      /**
       * ⚠️ EOF 时必须处理残留缓冲区。
       *
       * 有些代理不会在最后一帧后补空行，分隔符永远等不到 ——
       * 剩余内容（往往就是最后一帧，含 usage）会被静默丢弃。
       */
      const remainder = flushSseRemainder(buffer);
      if (remainder) {
        const emitted = parseFrame(remainder);
        if (emitted) yield emitted;
      }
      buffer = '';
      reader.releaseLock();
    }
  }

  /**
   * Anthropic 没有官方嵌入接口（历史上推荐 [V]）。
   * 这里明确抛错，让上层路由到正确的供应商，而不是静默返回错误结果。
   */
  async embed(_request: EmbeddingRequest, _signal?: AbortSignal): Promise<EmbeddingResult> {
    throw new ProviderError({
      message: 'Anthropic 不提供嵌入接口，请把 embedding 路由到 openai / google / 本地模型',
      kind: 'invalid_request',
      provider: 'anthropic',
      retryable: false,
    });
  }

  async ping(signal?: AbortSignal): Promise<boolean> {
    try {
      await this.complete(
        {
          model: 'claude-3-5-haiku-latest',
          messages: [{ role: 'user', content: 'ping' }],
          maxTokens: 1,
        },
        signal,
      );
      return true;
    } catch (error) {
      return !(error instanceof ProviderError && error.kind === 'auth');
    }
  }
}
