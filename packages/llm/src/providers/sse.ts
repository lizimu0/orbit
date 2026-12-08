/**
 * SSE 帧边界检测。
 *
 * ── 为什么不能只找 `\n\n` ──
 *
 * SSE 规范允许 CRLF 行尾，而多家中间层会改写：
 *   Azure API Management、AWS ALB、Cloudflare、FastAPI 的 StreamingResponse
 * 都可能返回标准的 `\r\n\r\n`。
 *
 * 只按 `\n\n` 切帧时，`\r\n\r\n` 的流会**一直缓冲到 EOF**，
 * 然后剩余内容被静默丢弃 —— 客户端看到空回答，日志里没有任何错误。
 * 这是最难排查的一类故障：请求成功、状态码 200、内容为空。
 */

export interface SseBoundary {
  /** 分隔符起始位置 */
  index: number;
  /** 分隔符长度（2 或 4） */
  length: number;
}

/**
 * 找到下一个 SSE 帧边界。
 *
 * 返回 null 表示缓冲区里还没有完整帧（需要继续 read）。
 * 优先匹配更长的 `\r\n\r\n`，避免把它误判成 `\n\n` 而多切一个 `\r`。
 */
export function findSseBoundary(buffer: string): SseBoundary | null {
  const crlf = buffer.indexOf('\r\n\r\n');
  const lf = buffer.indexOf('\n\n');

  if (crlf === -1 && lf === -1) return null;
  if (crlf === -1) return { index: lf, length: 2 };
  if (lf === -1) return { index: crlf, length: 4 };
  // 两者都有：取更早出现的那个
  return crlf < lf ? { index: crlf, length: 4 } : { index: lf, length: 2 };
}

/**
 * 处理流结束时残留的缓冲区。
 *
 * 有些实现（尤其是代理缓冲）不会在最后一帧后补空行，
 * 于是 `\n\n` 永远等不到。EOF 时必须把剩余内容当作最后一帧处理，
 * 否则最后一段回答（往往包含 usage）会被丢弃。
 */
export function flushSseRemainder(buffer: string): string | null {
  const trimmed = buffer.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 两种供应商共用传输层。只有自然 EOF 才解析尾帧，消费方提前退出时直接关闭响应体。 */
export async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = findSseBoundary(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.length);
        yield frame;
        signal.throwIfAborted();
        boundary = findSseBoundary(buffer);
      }
    }
    const tail = flushSseRemainder(buffer + decoder.decode());
    if (tail) yield tail;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
