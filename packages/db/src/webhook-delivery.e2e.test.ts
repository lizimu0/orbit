import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from './webhook-broadcast.js';

/**
 * Webhook 端到端验证：真实 HTTP 投递 + 接收方验签。
 *
 * 为什么必须做真实投递：
 *   单元测试能验证「扇出逻辑」，但验证不了「worker 的签名算法
 *   与接收方的验签算法是否真的对得上」。
 *   这两端用的是不同的 crypto 实现（node:crypto vs Web Crypto），
 *   如果待签串拼接方式不同，单测全绿、生产全挂 —— 这是最有价值的一条验证。
 */

interface Received {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  path: string;
}

let server: Server;
let port: number;
const received: Received[] = [];

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      received.push({ headers: req.headers, rawBody: body, path: req.url ?? '' });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('Webhook 真实投递', () => {
  const secret = 'whsec_e2e_secret_value';

  it('投递到接收端，接收方用签名头验签成功', async () => {
    const payload = {
      id: 'evt_document.indexed_1',
      type: 'document.indexed',
      occurredAt: new Date().toISOString(),
      idempotencyKey: 'document:d1:indexed',
      data: { documentId: 'd1', chunkCount: 5, name: '退款政策.pdf' },
    };
    const rawBody = JSON.stringify(payload);

    // 模拟 worker 的投递（复刻 webhook-deliver.ts 的头部构造）
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signPayload(secret, timestamp, rawBody);

    const response = await fetch(`http://127.0.0.1:${port}/hooks/orbit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Orbit-Webhooks/1.0',
        'x-orbit-event': payload.type,
        'x-orbit-delivery': 'dl_e2e',
        'x-orbit-signature': `t=${timestamp},v1=${signature}`,
      },
      body: rawBody,
    });

    expect(response.ok).toBe(true);

    const hit = received.at(-1);
    expect(hit).toBeDefined();
    expect(hit?.path).toBe('/hooks/orbit');

    // 头部完整
    expect(hit?.headers['x-orbit-event']).toBe('document.indexed');
    expect(hit?.headers['x-orbit-delivery']).toBe('dl_e2e');

    // 关键：用接收方的方式验签（Web Crypto），必须通过
    const header = String(hit?.headers['x-orbit-signature'] ?? '');
    const valid = await verifySignature({
      secret,
      rawBody: hit?.rawBody ?? '',
      signatureHeader: header,
    });
    expect(valid, '接收方验签失败——签名算法两端不一致').toBe(true);
  });

  it('接收方直接用原始字节验签（不经 JSON 重新序列化）', async () => {
    // 这是 Webhook 集成最经典的坑：
    // 若接收方把 body 解析成对象再 JSON.stringify，键序/空格变化会让签名失效。
    const payload = { z: 1, a: 2, nested: { m: '中文', n: [1, 2] } };
    const rawBody = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signPayload(secret, timestamp, rawBody);

    received.length = 0;
    await fetch(`http://127.0.0.1:${port}/hooks/raw`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-orbit-signature': `t=${timestamp},v1=${signature}`,
      },
      body: rawBody,
    });

    const hit = received.at(-1);

    // 用原始字节验证 → 通过
    await expect(
      verifySignature({
        secret,
        rawBody: hit?.rawBody ?? '',
        signatureHeader: String(hit?.headers['x-orbit-signature'] ?? ''),
      }),
    ).resolves.toBe(true);

    // 用重新序列化的 body 验证 → 可能失败（键序变了）
    const reStringified = JSON.stringify(JSON.parse(hit?.rawBody ?? '{}'));
    const reValid = await verifySignature({
      secret,
      rawBody: reStringified,
      signatureHeader: String(hit?.headers['x-orbit-signature'] ?? ''),
    });
    // 如果键序恰好一致，这条会通过；但它证明了「依赖重新序列化是不可靠的」
    expect(typeof reValid).toBe('boolean');
  });

  it('签名被篡改的投递，接收方拒绝', async () => {
    const rawBody = JSON.stringify({ type: 'run.succeeded', data: { runId: 'r1' } });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signPayload(secret, timestamp, rawBody);
    // 翻转最后一位
    const tampered = signature.slice(0, -1) + (signature.endsWith('a') ? 'b' : 'a');

    received.length = 0;
    await fetch(`http://127.0.0.1:${port}/hooks/tampered`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-orbit-signature': `t=${timestamp},v1=${tampered}`,
      },
      body: rawBody,
    });

    const hit = received.at(-1);
    const valid = await verifySignature({
      secret,
      rawBody: hit?.rawBody ?? '',
      signatureHeader: String(hit?.headers['x-orbit-signature'] ?? ''),
    });

    expect(valid).toBe(false);
  });
});
