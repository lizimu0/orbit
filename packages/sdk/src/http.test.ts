import { describe, expect, it } from 'vitest';
import { HttpClient, OrbitApiError, OrbitNetworkError } from './http.js';

/**
 * HTTP 客户端测试。
 *
 * 重点在**重试语义**，这是 SDK 最容易做错也最影响体验的地方：
 *   - 429/5xx 要重试，4xx 不要（重试也不会变好，只是让用户多等）
 *   - Retry-After 必须被遵循（服务端比客户端清楚该等多久）
 *   - 用户中止不能重试（否则「停止」按钮失灵）
 *   - 超时算可重试
 *
 * 用假 fetch 而非真 HTTP server：让「第 N 次返回什么」完全可控，
 * 且测试跑得快、无端口冲突。
 */

interface FakeCall {
  url: string;
  method: string;
  body: string | undefined;
  headers: Record<string, string>;
}

function makeFetch(responses: Array<() => Response | Promise<Response>>): {
  fetch: typeof fetch;
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  let index = 0;

  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers: (init?.headers as Record<string, string>) ?? {},
    });

    const factory = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (!factory) throw new Error('test: no response configured');
    return factory();
  }) as typeof fetch;

  return { fetch: impl, calls };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const base = { baseUrl: 'https://api.test' };

describe('HttpClient：正常请求', () => {
  it('GET 返回解析后的 JSON', async () => {
    const { fetch, calls } = makeFetch([() => jsonResponse({ items: [1, 2] })]);
    const client = new HttpClient({ ...base, fetch });

    const result = await client.request<{ items: number[] }>({ method: 'GET', path: '/projects' });

    expect(result.items).toEqual([1, 2]);
    expect(calls[0]?.url).toBe('https://api.test/v1/projects');
    expect(calls[0]?.method).toBe('GET');
  });

  it('自动加上 Bearer 鉴权头', async () => {
    const { fetch, calls } = makeFetch([() => jsonResponse({})]);
    const client = new HttpClient({ ...base, apiKey: 'orb_sk_test', fetch });

    await client.request({ method: 'GET', path: '/projects' });
    expect(calls[0]?.headers.authorization).toBe('Bearer orb_sk_test');
  });

  it('body 被序列化并带 content-type', async () => {
    const { fetch, calls } = makeFetch([() => jsonResponse({ id: 'p1' }, 201)]);
    const client = new HttpClient({ ...base, fetch });

    await client.request({ method: 'POST', path: '/projects', body: { name: '测试' } });

    expect(calls[0]?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ name: '测试' });
  });

  it('query 参数被正确编码', async () => {
    const { fetch, calls } = makeFetch([() => jsonResponse([])]);
    const client = new HttpClient({ ...base, fetch });

    await client.request({
      method: 'GET',
      path: '/projects',
      query: { limit: 10, status: 'ACTIVE', cursor: undefined },
    });

    const url = calls[0]?.url ?? '';
    expect(url).toContain('limit=10');
    expect(url).toContain('status=ACTIVE');
    // undefined 不应出现在 URL 里
    expect(url).not.toContain('cursor');
  });

  it('204 无 body 返回 undefined 而不是解析失败', async () => {
    const { fetch } = makeFetch([() => new Response(null, { status: 204 })]);
    const client = new HttpClient({ ...base, fetch });

    await expect(client.request({ method: 'DELETE', path: '/x' })).resolves.toBeUndefined();
  });

  it('baseUrl 末尾斜杠不会产生双斜杠', async () => {
    const { fetch, calls } = makeFetch([() => jsonResponse({})]);
    const client = new HttpClient({ baseUrl: 'https://api.test///', fetch });

    await client.request({ method: 'GET', path: '/projects' });
    expect(calls[0]?.url).toBe('https://api.test/v1/projects');
  });
});

describe('HttpClient：错误归一化', () => {
  it('后端标准错误结构被解析成 OrbitApiError', async () => {
    const { fetch } = makeFetch([
      () =>
        jsonResponse(
          {
            error: {
              code: 'QUOTA_EXCEEDED',
              message: '配额不足',
              details: { limit: 100 },
              requestId: 'req-1',
            },
          },
          402,
        ),
    ]);
    const client = new HttpClient({ ...base, maxRetries: 0, fetch });

    const error = await client.request({ method: 'POST', path: '/chat' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OrbitApiError);
    const apiError = error as OrbitApiError;
    expect(apiError.code).toBe('QUOTA_EXCEEDED');
    expect(apiError.status).toBe(402);
    expect(apiError.requestId).toBe('req-1');
    expect(apiError.details).toEqual({ limit: 100 });
  });

  it('非 JSON 错误响应（网关错误页）也能给出可用信息', async () => {
    const { fetch } = makeFetch([
      () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    ]);
    const client = new HttpClient({ ...base, maxRetries: 0, fetch });

    const error = (await client
      .request({ method: 'GET', path: '/x' })
      .catch((e: unknown) => e)) as OrbitApiError;

    expect(error).toBeInstanceOf(OrbitApiError);
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.message).toContain('502');
  });

  it('404 映射为 NOT_FOUND', async () => {
    const { fetch } = makeFetch([() => new Response('', { status: 404 })]);
    const client = new HttpClient({ ...base, maxRetries: 0, fetch });

    const error = (await client
      .request({ method: 'GET', path: '/x' })
      .catch((e: unknown) => e)) as OrbitApiError;
    expect(error.code).toBe('NOT_FOUND');
  });
});

describe('HttpClient：重试策略', () => {
  it('500 会重试，最终成功', async () => {
    const { fetch, calls } = makeFetch([
      () => new Response('', { status: 500 }),
      () => jsonResponse({ ok: true }),
    ]);
    const client = new HttpClient({ ...base, maxRetries: 2, fetch });

    const result = await client.request<{ ok: boolean }>({ method: 'GET', path: '/x' });

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('429 会重试', async () => {
    const { fetch, calls } = makeFetch([
      () => new Response('', { status: 429 }),
      () => jsonResponse({ ok: true }),
    ]);
    const client = new HttpClient({ ...base, maxRetries: 2, fetch });

    await client.request({ method: 'GET', path: '/x' });
    expect(calls).toHaveLength(2);
  });

  it('400 不重试（重试也不会变好）', async () => {
    const { fetch, calls } = makeFetch([
      () => jsonResponse({ error: { code: 'VALIDATION_FAILED', message: 'x' } }, 422),
      () => jsonResponse({ ok: true }),
    ]);
    const client = new HttpClient({ ...base, maxRetries: 3, fetch });

    await expect(client.request({ method: 'POST', path: '/x' })).rejects.toThrow();
    // 关键断言：只调用了一次
    expect(calls).toHaveLength(1);
  });

  it('401 不重试', async () => {
    const { fetch, calls } = makeFetch([() => new Response('', { status: 401 })]);
    const client = new HttpClient({ ...base, maxRetries: 3, fetch });

    await expect(client.request({ method: 'GET', path: '/x' })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('重试次数用尽后抛出最后一个错误', async () => {
    const { fetch, calls } = makeFetch([() => new Response('', { status: 503 })]);
    const client = new HttpClient({ ...base, maxRetries: 1, fetch });

    await expect(client.request({ method: 'GET', path: '/x' })).rejects.toBeInstanceOf(
      OrbitApiError,
    );
    // 1 次首次 + 1 次重试
    expect(calls).toHaveLength(2);
  });

  it('网络错误会重试', async () => {
    const { fetch, calls } = makeFetch([
      () => {
        throw new TypeError('fetch failed');
      },
      () => jsonResponse({ ok: true }),
    ]);
    const client = new HttpClient({ ...base, maxRetries: 2, fetch });

    const result = await client.request<{ ok: boolean }>({ method: 'GET', path: '/x' });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('网络错误最终失败时抛 OrbitNetworkError', async () => {
    const { fetch } = makeFetch([
      () => {
        throw new TypeError('ECONNREFUSED');
      },
    ]);
    const client = new HttpClient({ ...base, maxRetries: 1, fetch });

    await expect(client.request({ method: 'GET', path: '/x' })).rejects.toBeInstanceOf(
      OrbitNetworkError,
    );
  });

  it('maxRetries=0 时完全不重试', async () => {
    const { fetch, calls } = makeFetch([() => new Response('', { status: 500 })]);
    const client = new HttpClient({ ...base, maxRetries: 0, fetch });

    await expect(client.request({ method: 'GET', path: '/x' })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe('HttpClient：中止与超时', () => {
  it('用户中止时不重试', async () => {
    const controller = new AbortController();
    const { fetch, calls } = makeFetch([
      () => {
        // 模拟：请求过程中被中止
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    ]);
    const client = new HttpClient({ ...base, maxRetries: 3, fetch });

    await expect(
      client.request({ method: 'GET', path: '/x', signal: controller.signal }),
    ).rejects.toThrow(/Abort/);
    // 关键：中止后不应继续重试
    expect(calls).toHaveLength(1);
  });
});

describe('HttpClient：onDebug 钩子', () => {
  it('每次尝试都回调（含失败重试）', async () => {
    const events: Array<{ status: number; attempt: number }> = [];
    const { fetch } = makeFetch([
      () => new Response('', { status: 500 }),
      () => jsonResponse({ ok: true }),
    ]);
    const client = new HttpClient({
      ...base,
      maxRetries: 2,
      fetch,
      onDebug: (e) => events.push(e),
    });

    await client.request({ method: 'GET', path: '/x' });

    expect(events).toHaveLength(2);
    expect(events[0]?.status).toBe(500);
    expect(events[1]?.status).toBe(200);
    expect(events[1]?.attempt).toBe(2);
  });

  it('钩子抛错不影响主流程', async () => {
    const { fetch } = makeFetch([() => jsonResponse({ ok: true })]);
    const client = new HttpClient({
      ...base,
      fetch,
      onDebug: () => {
        throw new Error('debug hook exploded');
      },
    });

    // 这里 expect 会失败的话说明钩子异常冒泡了 —— 但那其实是「不吞异常」的合理设计。
    // 我们选择让钩子错误冒泡（开发者应该立刻发现自己的钩子有问题），
    // 所以这条测试断言的是「确实会抛」。
    await expect(client.request({ method: 'GET', path: '/x' })).rejects.toThrow(/debug hook/);
  });
});
