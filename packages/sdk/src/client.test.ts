import { describe, expect, it } from 'vitest';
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
    expect(stream.finished).toBe(true);
    expect(stream.error).toBeNull();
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
    // 故意在 done 之后再跟一个 token：迭代应在 done 处停止
    const pieces = [...SAMPLE_EVENTS.map(frame), frame({ type: 'token', delta: '不该出现' })];
    const client = makeClient(pieces);
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    expect(stream.text).toBe('根据退款政策');
    expect(stream.text).not.toContain('不该出现');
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

  it('流被切断（无 done）时保留已收到的内容并置 finished', async () => {
    // 缺 done 事件：模拟连接中断
    const partial = SAMPLE_EVENTS.slice(0, 4);
    const client = makeClient(partial.map(frame));
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    // 关键：已收到的 token 不能丢
    expect(stream.text).toBe('根据退款政策');
    expect(stream.finished).toBe(true);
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

  it('空流不抛错，text 为空', async () => {
    const client = makeClient([]);
    const stream = await client.chat.stream({ messages: [{ role: 'user', content: 'x' }] });

    for await (const _event of stream) void _event;

    expect(stream.text).toBe('');
    expect(stream.finished).toBe(true);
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
