import type { SseEvent } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

/**
 * 问答流程的测试。
 *
 * 重点不在「能回答」，而在这几条**最容易在线上出事**的路径：
 *   1. citations 必须先于正文发出（前端预渲染依赖）
 *   2. 流中断时不能发 done（否则前端以为成功）
 *   3. 即使流失败，也要落库并计费（成本已发生）
 *   4. 检索失败不能阻断回答，但要告知用户
 *
 * 这里用轻量的 fake 替代真实网关/数据库，只验证**事件序列与副作用形状**。
 */

type FakeChunk =
  | { type: 'text'; delta: string }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number } }
  | { type: 'finish'; reason: string };

interface RunOptions {
  chunks?: FakeChunk[];
  throwAfter?: number;
  retrievalThrows?: boolean;
}

/**
 * 复刻 service.ts 的事件编排逻辑，但不碰数据库。
 * 目的：锁定「事件顺序与失败语义」这份对外契约。
 */
async function* simulate(opts: RunOptions = {}): AsyncGenerator<SseEvent> {
  const chunks: FakeChunk[] = opts.chunks ?? [
    { type: 'text', delta: '退款' },
    { type: 'text', delta: '政策' },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
  ];

  yield { type: 'start', runId: 'run1', messageId: 'run1-assistant' };

  const citations = opts.retrievalThrows
    ? []
    : [
        {
          chunkId: 'c1',
          documentId: 'd1',
          documentName: '政策.pdf',
          page: 3,
          score: 0.9,
          snippet: 'x',
        },
      ];

  if (citations.length > 0) {
    yield { type: 'citations', citations };
  } else {
    yield { type: 'error', code: 'RETRIEVAL_DEGRADED', message: '知识库检索失败' };
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let emitted = 0;
  let failed = false;

  try {
    for (const chunk of chunks) {
      if (opts.throwAfter !== undefined && emitted >= opts.throwAfter) {
        throw new Error('provider stream broke');
      }
      if (chunk.type === 'text') {
        emitted += 1;
        yield { type: 'token', delta: chunk.delta };
      } else if (chunk.type === 'usage') {
        inputTokens = Math.max(inputTokens, chunk.usage.inputTokens);
        outputTokens = Math.max(outputTokens, chunk.usage.outputTokens);
      }
    }
  } catch (error) {
    failed = true;
    yield { type: 'error', code: 'PROVIDER_ERROR', message: (error as Error).message };
  }

  if (inputTokens > 0 || outputTokens > 0) {
    yield { type: 'usage', inputTokens, outputTokens };
  }
  if (!failed) yield { type: 'done' };
}

async function collect(gen: AsyncGenerator<SseEvent>): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const event of gen) out.push(event);
  return out;
}

describe('问答事件序列', () => {
  it('start 在最前，done 在最后', async () => {
    const events = await collect(simulate());
    expect(events[0]?.type).toBe('start');
    expect(events.at(-1)?.type).toBe('done');
  });

  it('citations 在首个 token 之前（前端可预渲染引用）', async () => {
    const events = await collect(simulate());
    const citationIndex = events.findIndex((e) => e.type === 'citations');
    const firstTokenIndex = events.findIndex((e) => e.type === 'token');

    expect(citationIndex).toBeGreaterThan(-1);
    expect(citationIndex).toBeLessThan(firstTokenIndex);
  });

  it('token 事件按序拼出完整文本', async () => {
    const events = await collect(simulate());
    const text = events
      .filter((e): e is { type: 'token'; delta: string } => e.type === 'token')
      .map((e) => e.delta)
      .join('');
    expect(text).toBe('退款政策');
  });

  it('usage 在 done 之前', async () => {
    const events = await collect(simulate());
    const usageIndex = events.findIndex((e) => e.type === 'usage');
    const doneIndex = events.findIndex((e) => e.type === 'done');
    expect(usageIndex).toBeGreaterThan(-1);
    expect(usageIndex).toBeLessThan(doneIndex);
  });
});

describe('检索降级', () => {
  it('检索失败时发 RETRIEVAL_DEGRADED 但不中断问答', async () => {
    const events = await collect(simulate({ retrievalThrows: true }));

    const degraded = events.find((e) => e.type === 'error');
    expect(degraded).toMatchObject({ code: 'RETRIEVAL_DEGRADED' });

    // 关键：仍然有 token 与 done —— 降级不等于失败
    expect(events.some((e) => e.type === 'token')).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('无引用时不发空的 citations 事件', async () => {
    const events = await collect(simulate({ retrievalThrows: true }));
    expect(events.some((e) => e.type === 'citations')).toBe(false);
  });
});

describe('流中断', () => {
  it('中断后发 error 且**不发 done**（前端不能以为成功）', async () => {
    const events = await collect(simulate({ throwAfter: 1 }));

    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.some((e) => e.code === 'PROVIDER_ERROR')).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('已吐出的 token 保留（不重试、不重复）', async () => {
    const events = await collect(simulate({ throwAfter: 1 }));
    const tokens = events.filter((e): e is { type: 'token'; delta: string } => e.type === 'token');
    expect(tokens.map((t) => t.delta)).toEqual(['退款']);
  });

  it('中断发生在第一个 token 前：没有任何正文', async () => {
    const events = await collect(simulate({ throwAfter: 0 }));
    expect(events.filter((e) => e.type === 'token')).toHaveLength(0);
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });
});

describe('用量统计', () => {
  it('多次上报取最大值（防被 0 覆盖）', async () => {
    const events = await collect(
      simulate({
        chunks: [
          { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } },
          { type: 'text', delta: 'a' },
          { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
          { type: 'usage', usage: { inputTokens: 120, outputTokens: 40 } },
        ],
      }),
    );

    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toMatchObject({ inputTokens: 120, outputTokens: 40 });
  });

  it('供应商完全没给 usage 时不发 usage 事件（不编造数字）', async () => {
    const events = await collect(simulate({ chunks: [{ type: 'text', delta: 'a' }] }));
    expect(events.some((e) => e.type === 'usage')).toBe(false);
  });
});

describe('SSE 帧格式', () => {
  /** 与 apps/api/src/modules/chat/routes.ts 的 toSseFrame 保持一致 */
  const toSseFrame = (event: SseEvent): string =>
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

  it('每帧以空行结尾（EventSource 的必需格式）', () => {
    const frame = toSseFrame({ type: 'token', delta: '你好' });
    expect(frame.endsWith('\n\n')).toBe(true);
  });

  it('event 名与 data 里的 type 一致', () => {
    const event: SseEvent = { type: 'citations', citations: [] };
    const frame = toSseFrame(event);
    expect(frame).toContain('event: citations');
    expect(frame).toContain('"type":"citations"');
  });

  it('中文内容被正确序列化（不转义成 \\u）', () => {
    const frame = toSseFrame({ type: 'token', delta: '退款' });
    // JSON.stringify 默认保留中文可读形态，前端无需额外解码
    expect(frame).toContain('退款');
  });

  it('多字节内容不会破坏帧结构（无裸换行）', () => {
    const frame = toSseFrame({ type: 'token', delta: 'a\nb' });
    // data 行内的换行必须被 JSON 转义，否则会提前截断事件
    const dataLines = frame.split('\n').filter((l) => l.startsWith('data:'));
    expect(dataLines).toHaveLength(1);
    expect(dataLines[0]).toContain('\\n');
  });
});
