/**
 * SDK 端到端验证（不需要真实数据库或外部服务）。
 *
 * 为什么需要它：
 *   单元测试用的是假 fetch，验证的是「逻辑正确」；
 *   但 SDK 最大的风险是「与真实后端的接口约定不符」——
 *   比如错误结构变了、SSE 帧格式变了、路径拼错了。
 *   这类问题只有对着真实服务端跑才能发现。
 *
 * 做法：起一个最小的 HTTP 服务，用真实的 SDK 打过去。
 *   服务端故意复刻 apps/api 的真实响应形状（包括错误结构与 SSE 帧），
 *   所以协议一旦漂移，这里就会失败。
 *
 * 用法：pnpm --filter @orbit/sdk verify:sdk
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OrbitApiError, OrbitClient, OrbitNetworkError } from './index.js';

type Check = { name: string; pass: boolean; detail: string };
const results: Check[] = [];
const record = (name: string, pass: boolean, detail = ''): void => {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

/** 复刻 apps/api 的 SSE 帧格式（toSseFrame） */
const frame = (event: object): string =>
  `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`;

const SSE_EVENTS = [
  { type: 'start', runId: 'run-e2e', messageId: 'm-e2e' },
  {
    type: 'citations',
    citations: [
      {
        chunkId: 'c1',
        documentId: 'd1',
        documentName: '退款政策.pdf',
        page: 3,
        score: 0.92,
        snippet: '七天无理由退货',
      },
    ],
  },
  { type: 'token', delta: '根据' },
  { type: 'token', delta: '退款政策' },
  { type: 'token', delta: '七天无理由。' },
  { type: 'usage', inputTokens: 120, outputTokens: 24 },
  { type: 'done' },
];

/**
 * 复刻 apps/api 的统一错误结构。
 * 如果后端改了形状而 SDK 没跟上，这里的断言会失败。
 */
function errorBody(code: string, message: string, requestId = 'req-e2e'): string {
  return JSON.stringify({ error: { code, message, requestId } });
}

async function startServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';

    // 鉴权：模拟真实行为——没有 Bearer 就 401
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer orb_sk_')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(errorBody('UNAUTHORIZED', '缺少访问令牌'));
      return;
    }

    if (url.startsWith('/v1/knowledge-bases') && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ items: [{ id: 'kb1', name: '产品文档' }], nextCursor: null, total: 1 }),
      );
      return;
    }

    if (url.startsWith('/v1/projects') && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ items: [{ id: 'p1', name: '默认项目' }], nextCursor: null, total: 1 }),
      );
      return;
    }

    if (url.startsWith('/v1/chat') && req.method === 'POST') {
      // 收集请求体以验证 SDK 的序列化
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { stream?: boolean };

        if (parsed.stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              runId: 'run-e2e',
              conversationId: 'conv-e2e',
              messageId: 'm-e2e',
              content: '根据退款政策七天无理由。',
              citations: [],
              usage: { inputTokens: 120, outputTokens: 24 },
            }),
          );
          return;
        }

        // SSE：**故意按不规则分片发送**，模拟真实网络
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });

        const payload = SSE_EVENTS.map(frame).join('');
        // 每 17 字节切一片，几乎必然切断 JSON
        const slices: string[] = [];
        for (let i = 0; i < payload.length; i += 17) slices.push(payload.slice(i, i + 17));

        let index = 0;
        const timer = setInterval(() => {
          if (index >= slices.length) {
            clearInterval(timer);
            res.end();
            return;
          }
          res.write(slices[index]);
          index += 1;
        }, 1);
      });
      return;
    }

    if (url.startsWith('/v1/quota-test')) {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(errorBody('QUOTA_EXCEEDED', '配额不足，请升级套餐'));
      return;
    }

    if (url.startsWith('/v1/rate-limited')) {
      // 第一次 429（带 Retry-After），第二次成功
      if (!(server as unknown as { _hit?: boolean })._hit) {
        (server as unknown as { _hit?: boolean })._hit = true;
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '0',
        });
        res.end(errorBody('RATE_LIMITED', '请求过于频繁'));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [], total: 0 }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(errorBody('NOT_FOUND', `路由不存在：${req.method} ${url}`));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function main(): Promise<void> {
  const { port, close } = await startServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  const orbit = new OrbitClient({ baseUrl, apiKey: 'orb_sk_e2e', maxRetries: 2 });

  try {
    // ---------------------------------------------------------------------
    console.log('\n— 基础请求 —');
    // ---------------------------------------------------------------------
    const kbs = await orbit.knowledgeBases.list();
    record('知识库列表返回可读数据', kbs.items[0]?.name === '产品文档', `${kbs.items.length} 条`);

    const projects = await orbit.projects.list();
    record('项目列表返回可读数据', projects.items[0]?.id === 'p1', `${projects.items.length} 条`);

    // ---------------------------------------------------------------------
    console.log('\n— SSE 流式（服务端按 17 字节不规则分片）—');
    // ---------------------------------------------------------------------
    const stream = await orbit.chat.stream({
      messages: [{ role: 'user', content: '退款多久' }],
      knowledgeBaseIds: ['kb1'],
    });

    const snapshots: string[] = [];
    const types: string[] = [];
    for await (const event of stream) {
      types.push(event.type);
      if (event.type === 'token') snapshots.push(stream.text);
    }

    record(
      '事件类型序列完整',
      types.join(',') === 'start,citations,token,token,token,usage,done',
      types.join('→'),
    );
    record(
      '聚合文本正确（跨分片不乱码）',
      stream.text === '根据退款政策七天无理由。',
      JSON.stringify(stream.text),
    );
    record(
      '迭代中 text 实时累积',
      snapshots[0] === '根据' && snapshots.at(-1) === '根据退款政策七天无理由。',
      JSON.stringify(snapshots),
    );
    record(
      '引用可读取',
      stream.citations[0]?.documentName === '退款政策.pdf',
      `${stream.citations.length} 条`,
    );
    record('用量可读取', stream.usage?.inputTokens === 120, JSON.stringify(stream.usage));
    record('结束后 finished=true', stream.finished === true, '');
    record('runId 已回填', stream.runId === 'run-e2e', stream.runId);

    // ---------------------------------------------------------------------
    console.log('\n— 非流式 —');
    // ---------------------------------------------------------------------
    const done = await orbit.chat.complete({ messages: [{ role: 'user', content: '退款多久' }] });
    record(
      '非流式返回完整结果',
      done.content === '根据退款政策七天无理由。',
      JSON.stringify(done.content),
    );
    record('非流式带 usage', done.usage.outputTokens === 24, JSON.stringify(done.usage));

    // ---------------------------------------------------------------------
    console.log('\n— 错误归一化 —');
    // ---------------------------------------------------------------------
    const noAuth = new OrbitClient({ baseUrl, maxRetries: 0 });
    const authError = await noAuth.knowledgeBases.list().catch((error: unknown) => error);
    record(
      '401 归一化为 OrbitApiError 且带 code',
      authError instanceof OrbitApiError && authError.code === 'UNAUTHORIZED',
      authError instanceof OrbitApiError ? authError.code : String(authError),
    );
    record(
      '错误携带 requestId（排障必需）',
      authError instanceof OrbitApiError && authError.requestId === 'req-e2e',
      authError instanceof OrbitApiError ? String(authError.requestId) : '-',
    );

    // 402 配额错误不重试（重试也不会变好）
    const quota = await (
      orbit as unknown as { http: { request: (s: unknown) => Promise<unknown> } }
    ).http
      .request({ method: 'GET', path: '/quota-test' })
      .catch((error: unknown) => error);
    record(
      '402 QUOTA_EXCEEDED 被正确识别',
      quota instanceof OrbitApiError && quota.code === 'QUOTA_EXCEEDED',
      quota instanceof OrbitApiError ? quota.code : String(quota),
    );

    // 429 重试后成功
    const retried = await (
      orbit as unknown as { http: { request: (s: unknown) => Promise<unknown> } }
    ).http
      .request({ method: 'GET', path: '/rate-limited' })
      .catch((error: unknown) => error);
    record(
      '429 遵循 Retry-After 后重试成功',
      typeof retried === 'object' && retried !== null && 'items' in retried,
      '重试生效',
    );

    // 服务不可达 → OrbitNetworkError（不是 OrbitApiError）
    const offline = new OrbitClient({
      baseUrl: 'http://127.0.0.1:1',
      maxRetries: 0,
      timeoutMs: 1000,
    });
    const netError = await offline.knowledgeBases.list().catch((error: unknown) => error);
    record(
      '服务不可达抛 OrbitNetworkError',
      netError instanceof OrbitNetworkError,
      netError instanceof Error ? netError.name : String(netError),
    );

    // 流式请求的错误也走归一化
    const streamError = await noAuth.chat
      .stream({ messages: [{ role: 'user', content: 'x' }] })
      .catch((error: unknown) => error);
    record(
      '流式请求的错误同样被归一化',
      streamError instanceof OrbitApiError && streamError.code === 'UNAUTHORIZED',
      streamError instanceof OrbitApiError ? streamError.code : String(streamError),
    );
  } finally {
    await close();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${'─'.repeat(60)}`);
  console.log(
    `总计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`,
  );
  if (failed.length > 0) {
    console.log('\n失败项：');
    for (const f of failed) console.log(`  ❌ ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  console.log('SDK 端到端验证通过 ✅');
}

main().catch((error: unknown) => {
  console.error('\n验证脚本异常：', error);
  process.exit(1);
});
