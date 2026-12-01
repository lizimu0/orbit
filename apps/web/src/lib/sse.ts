import { getAccessToken, refreshSession, tenantHeaders } from './api-client';
import { API_BASE_URL } from './env';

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
  /** 流正常结束（收到 done 或流自然关闭） */
  onDone?: () => void;
}

export interface SseRequest {
  /** 相对 /v1 的路径，如 '/chat' */
  path: string;
  body: unknown;
  /** 中止控制器：用户点「停止」时触发 */
  signal?: AbortSignal;
}

/**
 * 发起 SSE 请求。
 *
 * 返回的 Promise 在**流结束时** resolve；解析过程中的事件通过 handlers 回调。
 * 这样调用方可以：
 *   - 立刻更新 UI（onEvent）
 *   - 等待最终完成（await）
 */
/** 发起请求并处理 401 续期；网络层错误统一包装后抛出。返回 null 表示用户主动中止 */
async function openStream(request: SseRequest, url: string): Promise<Response | null> {
  const buildRequest = () =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...tenantHeaders(),
        ...(getAccessToken() ? { authorization: `Bearer ${getAccessToken()}` } : {}),
      },
      body: JSON.stringify(request.body),
      credentials: 'include',
      ...(request.signal ? { signal: request.signal } : {}),
    });

  try {
    let response = await buildRequest();

    // 401 = access 过期（或从未带 token）：刷新后重试一次
    if (response.status === 401) {
      const refreshed = await refreshSession();
      if (refreshed) {
        response = await buildRequest();
      }
    }
    return response;
  } catch (error) {
    // 用户主动中止不算错误
    if (error instanceof DOMException && error.name === 'AbortError') {
      return null;
    }
    throw new Error(error instanceof Error ? error.message : '网络请求失败，请检查后端是否已启动');
  }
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

/** 抽干 reader 上的 SSE 帧；返回是否见过 done 事件 */
async function pumpFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  handlers: SseHandlers,
): Promise<boolean> {
  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    // SSE 事件以空行分隔。注意 \n\n 与 \r\n\r\n 都要处理。
    let boundary = findBoundary(buffer);
    while (boundary !== -1) {
      const rawEvent = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary.length);
      boundary = findBoundary(buffer);

      const event = parseFrame(rawEvent);
      if (!event) continue;

      if (event.type === 'done') sawDone = true;
      handlers.onEvent(event);
    }
  }
  return sawDone;
}

export async function streamSse(request: SseRequest, handlers: SseHandlers): Promise<void> {
  const url = `${API_BASE_URL}/v1${request.path}`;

  /**
   * ⚠️ **SSE 也必须带 Bearer token 并在 401 时续期（P1-11）。**
   *
   *   早期这里裸 `fetch`：
   *     - 没有 `authorization` 头（只靠 cookie）→ 与 api-client 的行为不一致
   *     - 没有 401 续期 → access token 15 分钟过期后，对话流直接失败，
   *       而其他请求都正常（它们走 api-client 会自动刷新）
   *
   *   用户表现为"聊到一半突然不能用了，刷新页面又好了"。
   *
   *   这里先尝试一次；401 时调 refreshSession() 换新 token 再重试一次。
   *   SSE 是长连接，不能用 api-client 的统一重试（那会读不到流）。
   */
  let response: Response | null;
  try {
    response = await openStream(request, url);
  } catch (error) {
    handlers.onError?.(error as Error);
    throw error;
  }

  // 用户主动中止：静默返回
  if (response === null) return;

  if (!response.ok) {
    const error = await readHttpError(response);
    handlers.onError?.(error);
    throw error;
  }

  if (!response.body) {
    const error = new Error('响应没有 body，无法读取流');
    handlers.onError?.(error);
    throw error;
  }

  const reader = response.body.getReader();

  let sawDone: boolean;
  try {
    sawDone = await pumpFrames(reader, handlers);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      // 用户中止：已收到的内容保留，不当作错误
      return;
    }
    const wrapped = error instanceof Error ? error : new Error(String(error));
    handlers.onError?.(wrapped);
    throw wrapped;
  } finally {
    reader.releaseLock();
  }

  // 流关闭。sawDone 为 false 说明连接被意外切断（未收到 done 事件）——
  // 调用方可通过 onDone 之外的信号判断，这里统一回调让上层决定如何提示。
  handlers.onDone?.();
  if (!sawDone) {
    handlers.onError?.(new Error('连接被中断，回答可能不完整'));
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
