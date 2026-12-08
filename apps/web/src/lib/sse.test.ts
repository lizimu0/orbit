import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindTenantScope, setAccessToken } from './api-client';
import { API_BASE_URL } from './env';
import { streamSse } from './sse';

const request = { path: '/chat', body: { messages: [{ role: 'user', content: '退款时间' }] } };
const frame = (event: { type: string } & Record<string, unknown>) =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const start = { type: 'start', runId: 'r1', messageId: 'm1' };
const token = { type: 'token', delta: '第一行\n第二行 😊' };
const done = { type: 'done' };
const providerError = { type: 'error', code: 'PROVIDER_ERROR', message: '上游超时' };
const usage = { type: 'usage', inputTokens: 8, outputTokens: 10 };

function capture(response: Response) {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(response));
  return { onEvent: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
}

/** 不关闭响应体，以便区分协议结束和连接关闭。 */
function openResponse(payload: string) {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
      },
      cancel,
    }),
  );
  return { response, cancel };
}

afterEach(() => {
  vi.unstubAllGlobals();
  bindTenantScope(null);
  setAccessToken(null);
});

describe('streamSse', () => {
  const payload = [start, token, usage, done].map(frame).join('');

  it.each([
    ['LF', payload, 1],
    ['CRLF', payload.replace(/\n/g, '\r\n'), 7],
    ['同一响应块', payload, 1024],
  ] as const)('%s 分片正确还原事件、中文及 emoji', async (_name, raw, chunkSize) => {
    const encoder = new TextEncoder();
    const data = encoder.encode(raw);
    const handlers = capture(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < data.length; i += chunkSize) {
              controller.enqueue(data.slice(i, i + chunkSize));
            }
            controller.close();
          },
        }),
      ),
    );

    await streamSse(request, handlers);

    expect(handlers.onEvent.mock.calls).toEqual([[start], [token], [usage], [done]]);
    expect(handlers.onDone).toHaveBeenCalledOnce();
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it('跳过心跳和异常帧，并兼容多行 data', async () => {
    const handlers = capture(
      new Response(
        ': ping\n\nevent: token\n\ndata: {broken\n\n' +
          'event: token\ndata:{\ndata: "delta": "OK"\ndata: }\n\n' +
          frame(done),
      ),
    );

    await streamSse(request, handlers);

    expect(handlers.onEvent.mock.calls).toEqual([[{ type: 'token', delta: 'OK' }], [done]]);
  });

  it('读到 done 即结束并取消读取，忽略后续内容', async () => {
    const { response, cancel } = openResponse(payload + frame({ type: 'token', delta: '忽略' }));
    const handlers = capture(response);

    await streamSse(request, handlers);

    expect(handlers.onEvent.mock.calls).toEqual([[start], [token], [usage], [done]]);
    expect(handlers.onDone).toHaveBeenCalledOnce();
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it('EOF 缺少 done 时保留已收到的回答，只报告断线', async () => {
    const partial = `${frame(token)}${frame(done).slice(0, -1)}`;
    const handlers = capture(new Response(partial));

    await expect(streamSse(request, handlers)).rejects.toThrow('回答可能不完整');

    expect(handlers.onEvent.mock.calls).toEqual([[token]]);
    expect(handlers.onDone).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledOnce();
  });

  it('保留服务端的具体错误和后续用量', async () => {
    const handlers = capture(new Response([token, providerError, usage].map(frame).join('')));

    await streamSse(request, handlers);

    expect(handlers.onEvent.mock.calls).toEqual([[token], [providerError], [usage]]);
    expect(handlers.onDone).not.toHaveBeenCalled();
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it('检索降级后仍可正常完成', async () => {
    const degraded = { ...providerError, code: 'RETRIEVAL_DEGRADED' };
    const handlers = capture(new Response([degraded, token, done].map(frame).join('')));

    await streamSse(request, handlers);

    expect(handlers.onEvent.mock.calls).toEqual([[degraded], [token], [done]]);
    expect(handlers.onDone).toHaveBeenCalledOnce();
  });

  it('主动中止时唤醒挂起的读取，并保留已收到的回答', async () => {
    const { response, cancel } = openResponse(frame(token));
    const handlers = capture(response);
    const controller = new AbortController();
    const seen = new Promise<void>((resolve) =>
      handlers.onEvent.mockImplementation(() => resolve()),
    );
    const pending = streamSse({ ...request, signal: controller.signal }, handlers);

    await seen;
    controller.abort(new Error('用户停止'));
    await pending;

    expect(handlers.onEvent.mock.calls).toEqual([[token]]);
    expect(handlers.onDone).not.toHaveBeenCalled();
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('401 续期后携带新凭据重放同一工作区请求', async () => {
    bindTenantScope('first');
    setAccessToken('old');
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockImplementationOnce(async () => {
        bindTenantScope('second');
        return Response.json({ accessToken: 'new' });
      })
      .mockResolvedValueOnce(new Response(frame(done)));
    vi.stubGlobal('fetch', fetchMock);

    await streamSse(request, { onEvent: vi.fn() });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [initial, refresh, replay] = fetchMock.mock.calls;
    expect(refresh?.[0]).toBe(`${API_BASE_URL}/v1/auth/refresh`);
    expect(new Headers(initial?.[1]?.headers).get('authorization')).toBe('Bearer old');
    expect(new Headers(replay?.[1]?.headers).get('authorization')).toBe('Bearer new');
    expect(new Headers(replay?.[1]?.headers).get('x-tenant-id')).toBe('first');
    expect(replay?.[1]?.body).toBe(initial?.[1]?.body);
  });
});
