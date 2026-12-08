import { describe, expect, it, vi } from 'vitest';
import { OrbitClient } from './client.js';

/**
 * SDK 流式问答测试。
 *
 * 重点验证「句柄」这个设计的正确性：
 *   1. `for await` 能拿到逐 token 事件
 *   2. 迭代过程中 `text` 实时累积（打字机效果依赖它）
 *   3. 迭代结束后 `text` / `citations` / `usage` 都是完整的
 *   4. 重复迭代被拒绝（SSE 不可重放）
 *   5. 流被切断时保留已收到的内容
 *
 * 用假 fetch 返回可控的 SSE 字节流，无需真实服务端。
 */

const frame = (event: object): string =>
  `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`;

/** 构造一个按分片返回的 SSE Response */
function sseResponse(pieces: string[]): Response {
  const encoder = new TextEncoder();
  let index = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= pieces.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(pieces[index] ?? ''));
      index += 1;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const SAMPLE_EVENTS = [
  { type: 'start', runId: 'run-1', messageId: 'm-1' },
  {
    type: 'citations',
    citations: [
      {
        chunkId: 'c1',
        documentId: 'd1',
        documentName: '退款政策.pdf',
        page: 3,
        score: 0.9,
        snippet: '七天无理由退货',
      },
    ],
  },
  { type: 'token', delta: '根据' },
  { type: 'token', delta: '退款政策' },
  { type: 'usage', inputTokens: 120, outputTokens: 18 },
  { type: 'done' },
];

function makeClient(pieces: string[]): OrbitClient {
  return new OrbitClient({
    baseUrl: 'https://api.test',
    apiKey: 'orb_sk_test',
    fetch: (async () => sseResponse(pieces)) as unknown as typeof fetch,
  });
}

function openStreamClient(payload: string) {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
      },
      cancel,
    }),
  );
  const client = new OrbitClient({ baseUrl: 'https://api.test', fetch: async () => response });
  return { client, response, cancel };
}

describe('chat.stream：基本流程', () => {
  it('可迭代出所有事件', async () => {
    const client = makeClient(SAMPLE_EVENTS.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: '退款多久' }] });

    const types: string[] = [];
    for await (const event of stream) types.push(event.type);

    expect(types).toEqual(['start', 'citations', 'token', 'token', 'usage', 'done']);
  });

  it('结束后 text 是完整回答', async () => {
    const client = makeClient(SAMPLE_EVENTS.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: '退款多久' }] });

    for await (const _event of stream) {
      void _event;
    }

    expect(stream.text).toBe('根据退款政策');
  });

  it('结束后 citations 与 usage 都已填充', async () => {
    const client = makeClient(SAMPLE_EVENTS.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    expect(stream.citations).toHaveLength(1);
    expect(stream.citations[0]?.documentName).toBe('退款政策.pdf');
    expect(stream.citations[0]?.page).toBe(3);
    expect(stream.usage).toEqual({ inputTokens: 120, outputTokens: 18 });
    expect(stream.runId).toBe('run-1');
    expect(stream.conversationId).toBeUndefined();
    expect(stream.finished).toBe(true);
    expect(stream.error).toBeNull();
  });

  it('可用服务端 start 返回的会话 ID 续接流式与非流式对话', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.stream) {
        return sseResponse([
          frame({ type: 'start', runId: 'run-1', messageId: 'm-1', conversationId: 'conv-7' }),
          frame({ type: 'done' }),
        ]);
      }
      return Response.json({ conversationId: body.conversationId });
    });
    const client = new OrbitClient({ baseUrl: 'https://api.test', fetch: fetchMock });
    const messages = [{ role: 'user' as const, content: '继续' }];
    const stream = await client.chat.stream({ messages, conversationId: 'old-id' });

    for await (const event of stream) {
      if (event.type === 'start') expect(stream.conversationId).toBe(event.conversationId);
    }
    const result = await client.chat.complete({ messages, conversationId: stream.conversationId });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies.map((body) => body.conversationId)).toEqual(['old-id', 'conv-7']);
    expect(result.conversationId).toBe('conv-7');
  });

  it('迭代过程中 text 实时累积（打字机效果的数据源）', async () => {
    const client = makeClient(SAMPLE_EVENTS.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    const snapshots: string[] = [];
    for await (const event of stream) {
      if (event.type === 'token') snapshots.push(stream.text);
    }

    // 每次收到 token 后，text 应包含到当前为止的全部内容
    expect(snapshots).toEqual(['根据', '根据退款政策']);
  });

  it('拿到 done 后立即结束迭代（不等待连接关闭）', async () => {
    const pieces = [...SAMPLE_EVENTS.map(frame), frame({ type: 'token', delta: '不该出现' })];
    const { client, response, cancel } = openStreamClient(pieces.join(''));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const event of stream) {
      if (event.type === 'done') expect(stream.finished).toBe(true);
    }

    expect(stream.text).toBe('根据退款政策');
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });
});

describe('chat.stream：异常与边界', () => {
  it('重复迭代被拒绝并给出明确提示', async () => {
    const client = makeClient(SAMPLE_EVENTS.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    await expect(async () => {
      for await (const _event of stream) void _event;
    }).rejects.toThrow(/已被消费/);
  });

  it('流被切断（无 done）时保留已收到的内容并报告断线', async () => {
    // 缺 done 事件：模拟连接中断
    const partial = SAMPLE_EVENTS.slice(0, 4);
    const client = makeClient(partial.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    // 关键：已收到的 token 不能丢
    expect(stream.text).toBe('根据退款政策');
    expect(stream.finished).toBe(true);
    expect(stream.error).toBe('连接被中断，回答可能不完整');
  });

  it('调用方提前退出迭代时取消读取并保留已有回答', async () => {
    const partial = SAMPLE_EVENTS.slice(0, 4).map(frame).join('');
    const { client, response, cancel } = openStreamClient(partial);
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const event of stream) {
      if (event.type === 'token') break;
    }

    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
    expect(stream.text).toBe('根据');
    expect(stream.finished).toBe(true);
    expect(stream.error).toBeNull();
  });

  it('调用方中止时解除挂起的读取', async () => {
    const controller = new AbortController();
    const { client, cancel } = openStreamClient(frame({ type: 'token', delta: '已有回答' }));
    const stream = await client.chat.stream({
      messages: [{ role: 'user', content: 'x' }],
      signal: controller.signal,
    });
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();

    controller.abort(new Error('用户停止'));

    await expect(pending).resolves.toMatchObject({ done: true });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.text).toBe('已有回答');
    expect(stream.finished).toBe(true);
    expect(stream.error).toBeNull();
  });

  it('error 事件被记录到 error 字段，但迭代正常结束', async () => {
    const withError = [
      { type: 'start', runId: 'r', messageId: 'm' },
      { type: 'token', delta: '半句' },
      { type: 'error', code: 'PROVIDER_ERROR', message: '上游超时' },
    ];
    const client = makeClient(withError.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    expect(stream.error).toBe('上游超时');
    expect(stream.text).toBe('半句');
  });

  it('RETRIEVAL_DEGRADED 不计入 error（它是降级提示，不是失败）', async () => {
    const degraded = [
      { type: 'start', runId: 'r', messageId: 'm' },
      { type: 'error', code: 'RETRIEVAL_DEGRADED', message: '检索失败，本次未使用文档' },
      { type: 'token', delta: '直接回答' },
      { type: 'done' },
    ];
    const client = makeClient(degraded.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    expect(stream.error).toBeNull();
    expect(stream.text).toBe('直接回答');
  });

  it('任意分片方式都能正确解析（逐字节）', async () => {
    const full = SAMPLE_EVENTS.map(frame).join('');
    const pieces = [...full];
    const client = makeClient(pieces);
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    expect(stream.text).toBe('根据退款政策');
    expect(stream.citations).toHaveLength(1);
  });

  it('空流通过 error 报告中断，text 为空', async () => {
    const client = makeClient([]);
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    expect(stream.text).toBe('');
    expect(stream.finished).toBe(true);
    expect(stream.error).toBe('连接被中断，回答可能不完整');
  });
});

describe('chat.complete：非流式', () => {
  it('返回完整结果对象', async () => {
    const client = new OrbitClient({
      baseUrl: 'https://api.test',
      fetch: (async () =>
        new Response(
          JSON.stringify({
            runId: 'r1',
            conversationId: 'c1',
            messageId: 'm1',
            content: '完整回答',
            citations: [],
            usage: { inputTokens: 10, outputTokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    });

    const result = await client.chat.complete({ messages: [{ role: 'user', content: 'x' }] });

    expect(result.content).toBe('完整回答');
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });
});

describe('客户端构造校验', () => {
  it('缺少 baseUrl 时立刻报错（而不是等到第一次请求）', () => {
    expect(() => new OrbitClient({ baseUrl: '' })).toThrow(/baseUrl/);
  });
});

describe('项目和知识库的游标分页', () => {
  it.each(['projects', 'knowledgeBases'] as const)(
    '%s 可携带原筛选条件读取下一页',
    async (name) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({ items: [{ id: 'first' }], nextCursor: 'a+b', total: 2 }),
        )
        .mockResolvedValueOnce(
          Response.json({ items: [{ id: 'last' }], nextCursor: null, total: 2 }),
        );
      const client = new OrbitClient({ baseUrl: 'https://api.test', fetch: fetchMock });
      const list = (cursor?: string) =>
        name === 'projects'
          ? client.projects.list({ cursor, limit: 1, status: 'ACTIVE', q: '测试' })
          : client.knowledgeBases.list({ cursor, limit: 1, projectId: 'p1' });

      const first = await list();
      const second = await list(first.nextCursor ?? undefined);

      const urls = fetchMock.mock.calls.map(([input]) => new URL(String(input)));
      expect(urls[0]?.searchParams.has('cursor')).toBe(false);
      expect(urls[1]?.searchParams.get('cursor')).toBe('a+b');
      expect(urls[1]?.searchParams.get('limit')).toBe('1');
      if (name === 'projects') {
        expect(urls[1]?.searchParams.get('status')).toBe('ACTIVE');
        expect(urls[1]?.searchParams.get('q')).toBe('测试');
      } else {
        expect(urls[1]?.searchParams.get('projectId')).toBe('p1');
      }
      expect(second.items[0]?.id).toBe('last');
      expect(second.nextCursor).toBeNull();
      expect(second.total).toBe(2);
    },
  );
});
