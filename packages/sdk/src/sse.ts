import type { SseEvent } from './types.js';

/**
 * SSE 解析器。
 *
 * 与 apps/web/src/lib/sse.ts 的解析逻辑一致（那份在浏览器里用）。
 * 为什么复制一份而不是共享：
 *   web 的版本返回 `{type} & Record<string, unknown>`（前端需要宽松），
 *   SDK 的版本要返回 **强类型 SseEvent**（contracts 定义的联合类型）。
 *   共享会逼着 SDK 接受弱类型，得不偿失。
 *
 * 关键行为（都有对应测试）：
 *   - \n\n 与 \r\n\r\n 都能分帧
 *   - 半截 JSON 被忽略而非抛错（流被切断时保住已收到的内容）
 *   - 注释行（: ping）被跳过
 */

export interface SseParseHandlers {
  onEvent: (event: SseEvent) => void;
  /** 解析失败的单帧（不会中断流） */
  onMalformed?: (raw: string, error: unknown) => void;
}

/** 从 Response 读取 SSE 流并逐事件回调 */
export async function consumeSse(
  response: Response,
  handlers: SseParseHandlers,
  signal?: AbortSignal,
): Promise<void> {
  for await (const event of readSseEvents(response, signal, handlers.onMalformed)) {
    handlers.onEvent(event);
  }
}

/** 逐帧产出，使聚合状态在调用方取得当前事件时只包含已读内容。 */
export async function* readSseEvents(
  response: Response,
  signal?: AbortSignal,
  onMalformed?: SseParseHandlers['onMalformed'],
): AsyncGenerator<SseEvent> {
  if (!response.body) {
    throw new Error('响应没有 body，无法读取 SSE 流');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  // 释放 reader 锁不会关闭连接；调用方提前退出迭代时仍需停止上游生成。
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });

  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;

      buffer += decoder.decode(value, { stream: true });

      let boundary = findBoundary(buffer);
      while (boundary !== -1 && !signal?.aborted) {
        const raw = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.length);
        boundary = findBoundary(buffer);

        const event = parseFrame(raw);
        if (event) {
          yield event;
        } else if (raw.trim().length > 0 && !raw.startsWith(':')) {
          // 非注释且解析失败：可能是截断的帧，交给调用方记录
          onMalformed?.(raw, new Error('帧解析失败'));
        }
      }
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export function findBoundary(buffer: string): { index: number; length: number } | -1 {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');

  if (lf === -1 && crlf === -1) return -1;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

export function parseFrame(raw: string): SseEvent | null {
  const lines = raw.split(/\r?\n/);
  let data: string | null = null;
  let eventName: string | null = null;

  for (const line of lines) {
    if (line.startsWith('data:')) {
      const chunk = line.slice(5).replace(/^ /, '');
      data = data === null ? chunk : `${data}\n${chunk}`;
    } else if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    }
  }

  if (!data) return null;

  try {
    const parsed = JSON.parse(data) as { type?: string };
    const type = typeof parsed.type === 'string' ? parsed.type : eventName;
    if (!type) return null;
    return { ...parsed, type } as SseEvent;
  } catch {
    return null;
  }
}
