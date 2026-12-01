import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { S3Storage, type S3StorageConfig } from './s3.js';

/**
 * S3 驱动的契约测试：全部走注入的 fetchImpl，不碰真实 S3。
 *
 * 重点验证三件事：
 *   1. 请求形状（method / URL / 头）符合 S3 REST 语义
 *   2. SigV4 签名可被独立重算复现（防"看起来签了其实是错的"）
 *   3. 404/删除幂等等边界语义与 ObjectStorage 接口一致
 */

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
}

function makeStorage(handler: (req: CapturedRequest) => Response | Promise<Response>) {
  const requests: CapturedRequest[] = [];
  const config: S3StorageConfig = {
    endpoint: 'https://s3.example.com',
    region: 'us-east-1',
    bucket: 'orbit-test',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    forcePathStyle: true,
    // 固定时间戳 → 签名可复现
    now: () => new Date('2026-01-02T03:04:05.000Z'),
    fetchImpl: async (input, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const captured: CapturedRequest = {
        url: String(input),
        method: init?.method ?? 'GET',
        headers,
        ...(init?.body ? { body: init.body as Uint8Array } : {}),
      };
      requests.push(captured);
      return handler(captured);
    },
  };
  return { storage: new S3Storage(config), requests, config };
}

const okResponse = (body = '', headers: Record<string, string> = {}) =>
  new Response(body, { status: 200, headers });

function firstRequest(requests: CapturedRequest[]): CapturedRequest {
  const req = requests[0];
  if (!req) throw new Error('期望发出请求但一条都没有');
  return req;
}

describe('S3Storage 请求形状', () => {
  it('put 发出 PUT 到 path-style URL，带签名头与 content-type', async () => {
    const { storage, requests } = makeStorage(() => okResponse());
    const result = await storage.put('tenants/t1/kb/k1/d1/original.txt', Buffer.from('hello'), {
      contentType: 'text/plain',
      metadata: { tenant: 't1' },
    });

    expect(result).toEqual({
      key: 'tenants/t1/kb/k1/d1/original.txt',
      sizeBytes: 5,
      contentType: 'text/plain',
    });

    const req = firstRequest(requests);
    expect(req.method).toBe('PUT');
    expect(req.url).toBe('https://s3.example.com/orbit-test/tenants/t1/kb/k1/d1/original.txt');
    expect(req.headers['content-type']).toBe('text/plain');
    expect(req.headers['x-amz-meta-tenant']).toBe('t1');
    expect(req.headers['x-amz-date']).toBe('20260102T030405Z');
    expect(req.headers['x-amz-content-sha256']).toBe(
      createHash('sha256').update(Buffer.from('hello')).digest('hex'),
    );
    expect(req.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/us-east-1\/s3\/aws4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/,
    );
    // host 头不能出现在显式头里（fetch 自己会带，重复设置会被拒）
    expect(req.headers.host).toBeUndefined();
  });

  it('get 返回 body；404 返回 null', async () => {
    const { storage } = makeStorage((req) =>
      req.url.endsWith('/missing.txt')
        ? new Response('', { status: 404 })
        : okResponse('file-body'),
    );
    expect((await storage.get('a/b.txt'))?.toString()).toBe('file-body');
    expect(await storage.get('missing.txt')).toBeNull();
  });

  it('get 非 404 错误抛出且带状态码', async () => {
    const { storage } = makeStorage(() => new Response('boom', { status: 500 }));
    await expect(storage.get('x.txt')).rejects.toThrow('HTTP 500');
  });

  it('delete 幂等：204 与 404 都成功', async () => {
    for (const status of [204, 404]) {
      const { storage, requests } = makeStorage(() => new Response(null, { status }));
      await expect(storage.delete('x.txt')).resolves.toBeUndefined();
      expect(firstRequest(requests).method).toBe('DELETE');
    }
  });

  it('head 解析 content-length 与 content-type；404 返回 null', async () => {
    const { storage } = makeStorage((req) =>
      req.url.endsWith('/missing')
        ? new Response('', { status: 404 })
        : okResponse('', {
            'content-length': '42',
            'content-type': 'application/pdf',
          }),
    );
    expect(await storage.head('doc.pdf')).toEqual({
      key: 'doc.pdf',
      sizeBytes: 42,
      contentType: 'application/pdf',
    });
    expect(await storage.head('missing')).toBeNull();
  });

  it('put 失败抛错并带响应摘要', async () => {
    const { storage } = makeStorage(() => new Response('AccessDenied', { status: 403 }));
    await expect(storage.put('k', Buffer.from('x'), { contentType: 'text/plain' })).rejects.toThrow(
      'HTTP 403',
    );
  });

  it('非法 key 在发请求前被拒', async () => {
    const { storage, requests } = makeStorage(() => okResponse());
    await expect(storage.get('../escape')).rejects.toThrow('对象 key 非法');
    expect(requests).toHaveLength(0);
  });
});

describe('S3Storage SigV4 签名可复现', () => {
  /**
   * 独立重算签名：与实现使用同一套 AWS 规范，但代码路径完全分开 —
   * 若实现的 canonical request / stringToSign / 派钥 任一环节写错，
   * 这里的独立计算会得到不同结果。
   */
  function expectedSignature(params: {
    method: string;
    path: string;
    headers: Record<string, string>;
    payloadHash: string;
    config: S3StorageConfig;
  }): string {
    const { method, path, headers, payloadHash, config } = params;
    const amzDate = '20260102T030405Z';
    const dateStamp = '20260102';

    const allHeaders: Record<string, string> = {
      host: 's3.example.com',
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...headers,
    };
    const entries = Object.entries(allHeaders)
      .map(([k, v]) => [k.toLowerCase(), v.trim()] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    const canonicalHeaders = entries.map(([k, v]) => `${k}:${v}\n`).join('');
    const signedHeaders = entries.map(([k]) => k).join(';');

    const canonicalRequest = [method, path, '', canonicalHeaders, signedHeaders, payloadHash].join(
      '\n',
    );

    const sha256 = (d: string | Buffer) => createHash('sha256').update(d).digest('hex');
    const hmac = (k: Buffer | string, d: string) =>
      createHmac('sha256', k).update(d, 'utf8').digest();
    const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
    const kDate = hmac(`AWS4${config.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, config.region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    return createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  }

  it('PUT 的 Authorization 签名与独立重算一致', async () => {
    const { storage, requests, config } = makeStorage(() => okResponse());
    const key = 'tenants/t1/original.pdf';
    const body = Buffer.from('pdf-bytes');
    await storage.put(key, body, { contentType: 'application/pdf' });

    const req = firstRequest(requests);
    const payloadHash = createHash('sha256').update(body).digest('hex');
    const expected = expectedSignature({
      method: 'PUT',
      path: `/orbit-test/${key}`,
      headers: {
        'content-type': 'application/pdf',
      },
      payloadHash,
      config,
    });

    expect(req.headers.authorization).toContain(`Signature=${expected}`);
    expect(req.headers.authorization).toContain('SignedHeaders=');
  });
});
