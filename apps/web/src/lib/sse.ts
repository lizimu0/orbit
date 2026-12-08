import { fetchWithSession } from './api-client';

/**
 * SSE 客户端。
 *
 * 为什么不用 EventSource：
 *   标准 EventSource 只支持 GET，而 /v1/chat 需要 POST（要传 messages 数组）。
 *   所以用 fetch + ReadableStream 手动解析 SSE 帧。
 *
 * 为什么要手动解析而不是等完整响应：
 *   流式的全部意义就是「边生成边显示」。等完整响应等于退化成非流式。
 *
 * 帧格式（与 apps/api/src/modules/chat/routes.ts 的 toSseFrame 严格对应）：
 *   event: <type>\n
 *   data: <json>\n
 *   \n            ← 空行表示事件结束
 */

export interface SseHandlers {
  onEvent: (event: { type: string } & Record<string, unknown>) => void;
  onError?: (error: Error) => void;
  /** 仅在收到服务端发送的 done 时调用 */
  onDone?: () => void;
}

export interface SseRequest {
  /** 相对 /v1 的路径，如 '/chat' */
  path: string;
  body: unknown;
  /** 中止控制器：用户点「停止」时触发 */
  signal?: AbortSignal;
}

/** 读完错误响应体并包装成带 code 的 Error */
async function readHttpError(response: Response): Promise<Error> {
  // 错误响应是 JSON 而不是 SSE，读出来给用户看
  const text = await response.text().catch(() => '');
  let message = `请求失败（HTTP ${response.status}）`;
  let code = 'HTTP_ERROR';
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
    if (parsed.error?.message) message = parsed.error.message;
    if (parsed.error?.code) code = parsed.error.code;
  } catch {
    if (text) message = text.slice(0, 200);
  }
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

/** 读到 done 即停止，失败事件后仍允许服务端发送已发生的用量。 */
async function pumpFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  handlers: SseHandlers,
  signal?: AbortSignal,
): Promise<boolean> {
  const decoder = new TextDecoder();
  let buffer = '';
  let sawServerError = false;

  while (!signal?.aborted) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (error) {
      if (sawServerError) return false;
      throw error;
    }
    if (signal?.aborted) return false;
    if (chunk.done) {
      // 服务端失败时会省略 done，保留已收到的具体错误。
      if (sawServerError) return false;
      throw new Error('连接被中断，回答可能不完整');
    }

    buffer += decoder.decode(chunk.value, { stream: true });

    // SSE 事件以空行分隔。注意 \n\n 与 \r\n\r\n 都要处理。
    let boundary = findBoundary(buffer);
    while (boundary !== -1 && !signal?.aborted) {
      const rawEvent = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary.length);
      boundary = findBoundary(buffer);

      const event = parseFrame(rawEvent);
      if (!event) continue;

      handlers.onEvent(event);
      if (event.type === 'error' && event.code !== 'RETRIEVAL_DEGRADED') {
        sawServerError = true;
      }
      if (event.type === 'done') return !sawServerError && !signal?.aborted;
    }
  }
  return false;
}

export async function streamSse(request: SseRequest, handlers: SseHandlers): Promise<void> {
  const { signal } = request;
  if (signal?.aborted) return;
  try {
    const response = await fetchWithSession(request.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(request.body),
      signal,
    });
    if (signal?.aborted) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }
    if (!response.ok) throw await readHttpError(response);
    if (!response.body) throw new Error('响应没有 body，无法读取流');

    const reader = response.body.getReader();
    // releaseLock 不会关闭连接；取消读取才能解除挂起的 read 和释放上游资源。
    const cancel = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let sawDone: boolean;
    try {
      sawDone = await pumpFrames(reader, handlers, signal);
    } finally {
      signal?.removeEventListener('abort', cancel);
      cancel();
      reader.releaseLock();
    }
    if (sawDone) handlers.onDone?.();
  } catch (error) {
    if (signal?.aborted) return;
    const wrapped = error instanceof Error ? error : new Error(String(error));
    handlers.onError?.(wrapped);
    throw wrapped;
  }
}

function findBoundary(buffer: string): { index: number; length: number } | -1 {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');

  if (lf === -1 && crlf === -1) return -1;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

/** 解析一个 SSE 帧，取出 data 行的 JSON */
function parseFrame(raw: string): ({ type: string } & Record<string, unknown>) | null {
  const lines = raw.split(/\r?\n/);
  let data: string | null = null;
  let eventName: string | null = null;

  for (const line of lines) {
    if (line.startsWith('data:')) {
      // 多行 data 需拼接（本项目每帧只有一个 data 行，但按规范处理）
      const chunk = line.slice(5).replace(/^ /, '');
      data = data === null ? chunk : `${data}\n${chunk}`;
    } else if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    }
  }

  if (!data) return null;

  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    // data 里自带 type，优先用它；没有则回落到 event: 名
    const type = typeof parsed.type === 'string' ? parsed.type : eventName;
    if (!type) return null;
    return { ...parsed, type };
  } catch {
    // 半截 JSON（流被切断）：忽略这一帧，不要让整个流崩掉
    return null;
  }
}
