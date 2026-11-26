import { describe, expect, it } from 'vitest';
import { executeHttpTool, type HttpToolConfig, renderTemplate } from './http-tool.js';

/**
 * HTTP 工具执行测试。
 *
 * 重点不在「能调通」，而在**安全约束**与**失败语义**：
 *   - 重定向绝不自动跟随，且每一跳都复验
 *   - 响应体有大小上限（防 OOM）
 *   - 工具失败返回 ok:false 而不是抛错（Agent 要能继续决策）
 */

/** 构造一个可控的假 fetch */
function makeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init?: RequestInit }>;
} {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl: impl, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('renderTemplate', () => {
  it('替换简单占位', () => {
    expect(renderTemplate('Hello {{name}}', { name: 'World' })).toBe('Hello World');
  });

  it('替换嵌套路径', () => {
    expect(renderTemplate('{{user.id}}', { user: { id: 42 } })).toBe('42');
  });

  it('缺失变量渲染为空串（而不是 {{name}} 字面量）', () => {
    // 保留字面量会让 URL 里出现 {{x}}，请求必然失败且错误难懂
    expect(renderTemplate('/api/{{missing}}/x', {})).toBe('/api//x');
  });

  it('对象值被 JSON 序列化', () => {
    expect(renderTemplate('{{filter}}', { filter: { a: 1 } })).toBe('{"a":1}');
  });

  it('禁止访问原型链', () => {
    expect(renderTemplate('{{__proto__}}', {})).toBe('');
    expect(renderTemplate('{{constructor}}', {})).toBe('');
  });

  it('支持空白与点号', () => {
    expect(renderTemplate('{{ spaced }}', { spaced: 'v' })).toBe('v');
    expect(renderTemplate('{{a.b.c}}', { a: { b: { c: 'deep' } } })).toBe('deep');
  });
});

describe('executeHttpTool：正常调用', () => {
  it('GET 返回 JSON 并解析', async () => {
    const { fetchImpl, calls } = makeFetch(() => json({ price: 99 }));
    const config: HttpToolConfig = { url: 'https://8.8.8.8/api/price' };

    const result = await executeHttpTool(
      config,
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ price: 99 });
    expect(calls[0]?.url).toBe('https://8.8.8.8/api/price');
  });

  it('args 被用于 URL 模板替换', async () => {
    const { fetchImpl, calls } = makeFetch(() => json({}));
    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/api/items/{{itemId}}' },
      { args: { itemId: 'abc' } },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(calls[0]?.url).toBe('https://8.8.8.8/api/items/abc');
    expect(result.ok).toBe(true);
  });

  it('POST 带 body 且自动设 content-type', async () => {
    const { fetchImpl, calls } = makeFetch(() => json({ created: true }, 201));

    await executeHttpTool(
      {
        url: 'https://8.8.8.8/api/orders',
        method: 'POST',
        bodyTemplate: '{"item":"{{itemId}}"}',
      },
      { args: { itemId: 'x1' } },
      { fetchImpl, allowPrivateNetwork: true },
    );

    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(calls[0]?.init?.body).toBe('{"item":"x1"}');
  });

  it('非 JSON 响应（HTML）保留为文本', async () => {
    const { fetchImpl } = makeFetch(
      () =>
        new Response('<html>hi</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/x' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(typeof result.body).toBe('string');
    expect(result.body).toContain('<html>');
  });

  it('声明 JSON 但内容非法时不崩溃（保留原文）', async () => {
    const { fetchImpl } = makeFetch(
      () =>
        new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/x' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(result.ok).toBe(true);
    expect(typeof result.body).toBe('string');
  });

  it('HTTP 4xx 返回 ok:false 但保留状态码与响应体', async () => {
    const { fetchImpl } = makeFetch(() => json({ error: 'not found' }, 404));

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/x' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    // 响应体要保留：模型可能从中读到错误原因
    expect(result.body).toEqual({ error: 'not found' });
  });
});

describe('executeHttpTool：SSRF 防护', () => {
  it('内网 URL 在发请求之前就被拒绝（fetch 未被调用）', async () => {
    const { fetchImpl, calls } = makeFetch(() => json({}));

    const result = await executeHttpTool(
      { url: 'https://10.0.0.1/internal' },
      { args: {} },
      { fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('被禁止');
    // 关键：防护在发请求之前生效，不能让请求真的打出去
    expect(calls).toHaveLength(0);
  });

  it('云元数据地址被拒绝', async () => {
    const { fetchImpl, calls } = makeFetch(() => json({}));

    const result = await executeHttpTool(
      { url: 'https://169.254.169.254/latest/meta-data/' },
      { args: {} },
      { fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('169.254');
    expect(calls).toHaveLength(0);
  });

  it('模板替换后变成内网地址也拦截（防注入绕过）', async () => {
    const { fetchImpl, calls } = makeFetch(() => json({}));

    // 攻击者通过 args 把 URL 拼成内网地址
    const result = await executeHttpTool(
      { url: 'https://{{host}}/x' },
      { args: { host: '192.168.1.1' } },
      { fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('executeHttpTool：重定向必须手动处理', () => {
  it('绝不自动跟随重定向（init.redirect 必须是 manual）', async () => {
    const { fetchImpl, calls } = makeFetch(() => json({}));

    await executeHttpTool(
      { url: 'https://8.8.8.8/x' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    // 这条断言是防护的核心：如果 redirect 不是 manual，
    // 服务端 302 到内网就能绕过全部校验
    expect(calls[0]?.init?.redirect).toBe('manual');
  });

  it('重定向到内网被拒绝（最典型的 SSRF 绕过）', async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.includes('8.8.8.8')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest/meta-data/' },
        });
      }
      return json({ secret: 'should never reach here' });
    });

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/x' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('重定向目标被拒绝');
    // 只发出了第一次请求，没有跟随到内网
    expect(calls).toHaveLength(1);
  });

  it('重定向到合法公网目标时跟随', async () => {
    let hit = 0;
    const { fetchImpl, calls } = makeFetch(() => {
      hit += 1;
      if (hit === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://1.1.1.1/final' } });
      }
      return json({ arrived: true });
    });

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/start' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(result.ok).toBe(true);
    expect(result.body).toEqual({ arrived: true });
    expect(result.finalUrl).toBe('https://1.1.1.1/final');
    expect(calls).toHaveLength(2);
  });

  it('重定向次数超上限时失败（防无限跳转）', async () => {
    const { fetchImpl } = makeFetch(
      () => new Response(null, { status: 302, headers: { location: 'https://1.1.1.1/loop' } }),
    );

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/x' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('重定向次数超过上限');
  });

  it('累积记录所有经过校验的 IP（审计用）', async () => {
    let hit = 0;
    const { fetchImpl } = makeFetch(() => {
      hit += 1;
      if (hit === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://1.1.1.1/final' } });
      }
      return json({});
    });

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/start' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    // 初始 + 重定向目标都要记录，事后审计才知道实际访问了哪些 IP
    expect(result.resolvedIps).toContain('8.8.8.8');
    expect(result.resolvedIps).toContain('1.1.1.1');
  });
});

describe('executeHttpTool：资源限制', () => {
  it('响应体超过上限被截断（不 OOM）', async () => {
    const huge = 'x'.repeat(2 * 1024 * 1024); // 2MB
    const { fetchImpl } = makeFetch(
      () => new Response(huge, { status: 200, headers: { 'content-type': 'text/plain' } }),
    );

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/huge' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(typeof result.body).toBe('string');
    expect((result.body as string).length).toBeLessThan(huge.length);
    expect(result.body as string).toContain('已截断');
  });

  it('网络错误返回 ok:false 而不抛错（Agent 可继续决策）', async () => {
    const { fetchImpl } = makeFetch(() => {
      throw new TypeError('ECONNREFUSED');
    });

    const result = await executeHttpTool(
      { url: 'https://8.8.8.8/x' },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('请求失败');
    // 关键：不抛出，否则整个 run 会崩溃
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('超时通过 AbortSignal 传递', async () => {
    const { fetchImpl, calls } = makeFetch(() => json({}));

    await executeHttpTool(
      { url: 'https://8.8.8.8/x', timeoutMs: 1234 },
      { args: {} },
      { fetchImpl, allowPrivateNetwork: true },
    );

    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });
});
