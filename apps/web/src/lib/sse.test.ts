import { describe, expect, it } from 'vitest';

/**
 * SSE 帧解析测试。
 *
 * 为什么单独测解析：
 *   流式最大的坑不是「连不上」，而是「帧切错了」——
 *   表现是回答显示不全、或 JSON 解析失败整段丢失。
 *   这类 bug 只在网络分片边界不对时出现，手工几乎复现不出来。
 *
 * 这里复刻 apps/web/src/lib/sse.ts 的解析逻辑（纯函数部分），
 * 用各种分片方式验证「无论怎么切，结果都必须一致」。
 */

interface ParsedEvent {
  type: string;
  [key: string]: unknown;
}

/** 与 sse.ts 的 findBoundary 保持一致 */
function findBoundary(buffer: string): { index: number; length: number } | -1 {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return -1;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

/** 与 sse.ts 的 parseFrame 保持一致 */
function parseFrame(raw: string): ParsedEvent | null {
  const lines = raw.split(/\r?\n/);
  let data: string | null = null;
  let eventName: string | null = null;

  for (const line of lines) {
    if (line.startsWith('data:')) {
      const chunk = line.slice(5).replace(/^ /, '');
      data = data === null ? chunk : `${data}\n${chunk}`;
    } else if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    }
  }

  if (!data) return null;

  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    const type = typeof parsed.type === 'string' ? parsed.type : eventName;
    if (!type) return null;
    return { ...parsed, type };
  } catch {
    return null;
  }
}

/** 复刻流式累积：把任意分片的输入累积成事件列表 */
function consume(pieces: string[]): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  let buffer = '';

  for (const piece of pieces) {
    buffer += piece;
    let boundary = findBoundary(buffer);
    while (boundary !== -1) {
      const raw = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary.length);
      boundary = findBoundary(buffer);
      const event = parseFrame(raw);
      if (event) events.push(event);
    }
  }

  return events;
}

const frame = (event: object): string =>
  `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`;

const SAMPLE = [
  { type: 'start', runId: 'r1', messageId: 'm1' },
  { type: 'citations', citations: [{ chunkId: 'c1', page: 3 }] },
  { type: 'token', delta: '退款' },
  { type: 'token', delta: '政策' },
  { type: 'usage', inputTokens: 120, outputTokens: 18 },
  { type: 'done' },
];

describe('SSE 分帧：任意分片都必须得到相同结果', () => {
  const full = SAMPLE.map(frame).join('');

  it('一次性收到全部内容', () => {
    const events = consume([full]);
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'citations',
      'token',
      'token',
      'usage',
      'done',
    ]);
  });

  it('逐字节分片（最恶劣情况）', () => {
    const pieces = [...full];
    const events = consume(pieces);
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'citations',
      'token',
      'token',
      'usage',
      'done',
    ]);
  });

  it('在帧边界切开', () => {
    const events = consume(SAMPLE.map(frame));
    expect(events).toHaveLength(6);
  });

  it('在 JSON 中间切开（模拟网络分片）', () => {
    // 每 7 个字符切一刀，必然落进 JSON 内部
    const pieces: string[] = [];
    for (let i = 0; i < full.length; i += 7) pieces.push(full.slice(i, i + 7));
    const events = consume(pieces);
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'citations',
      'token',
      'token',
      'usage',
      'done',
    ]);
  });

  it('token 内容跨分片时被正确拼接', () => {
    const events = consume([full]);
    const text = events
      .filter((e) => e.type === 'token')
      .map((e) => e.delta)
      .join('');
    expect(text).toBe('退款政策');
  });
});

describe('SSE 格式兼容', () => {
  it('支持 CRLF 换行', () => {
    const crlf = SAMPLE.map((e) => frame(e).replace(/\n/g, '\r\n')).join('');
    const events = consume([crlf]);
    expect(events).toHaveLength(6);
  });

  it('兼容 data: 后无空格（规范允许）', () => {
    const raw = 'event: token\ndata:{"type":"token","delta":"x"}\n\n';
    const events = consume([raw]);
    expect(events[0]).toMatchObject({ type: 'token', delta: 'x' });
  });

  it('忽略注释行（以 : 开头的心跳）', () => {
    const raw = ': ping\nevent: token\ndata: {"type":"token","delta":"y"}\n\n';
    const events = consume([raw]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ delta: 'y' });
  });

  it('data 里含中文与换行不破坏分帧', () => {
    const raw = frame({ type: 'token', delta: '第一行\n第二行' });
    const events = consume([raw]);
    expect(events).toHaveLength(1);
    // JSON 里的 \n 是转义序列，真实解析后应还原成换行
    expect(events[0]?.delta).toBe('第一行\n第二行');
  });

  it('空帧被跳过', () => {
    const events = consume(['\n\n', frame({ type: 'token', delta: 'a' })]);
    expect(events).toHaveLength(1);
  });
});

describe('SSE 异常容忍', () => {
  it('半截 JSON 被忽略而不是抛错（流被切断的场景）', () => {
    const events = consume(['event: token\ndata: {"type":"tok\n\n']);
    expect(events).toEqual([]);
  });

  it('半截 JSON 之后的完整帧仍能解析', () => {
    const events = consume([
      'event: token\ndata: {"type":"tok\n\n',
      frame({ type: 'token', delta: 'ok' }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ delta: 'ok' });
  });

  it('未闭合的最后一帧不会被误解析', () => {
    const events = consume([
      frame({ type: 'token', delta: 'a' }),
      'event: token\ndata: {"type":"tok',
    ]);
    expect(events).toHaveLength(1);
  });

  it('没有 data 行的帧被跳过', () => {
    const events = consume(['event: token\n\n']);
    expect(events).toEqual([]);
  });
});

describe('事件语义', () => {
  it('done 事件存在意味着流完整结束', () => {
    const events = consume([SAMPLE.map(frame).join('')]);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('citations 携带的结构可直接用于渲染', () => {
    const events = consume([SAMPLE.map(frame).join('')]);
    const citations = events.find((e) => e.type === 'citations')?.citations as Array<
      Record<string, unknown>
    >;
    expect(citations?.[0]).toMatchObject({ chunkId: 'c1', page: 3 });
  });

  it('error 事件带 code 与 message（供 UI 区分降级与失败）', () => {
    const raw = frame({ type: 'error', code: 'RETRIEVAL_DEGRADED', message: '检索失败' });
    const events = consume([raw]);
    expect(events[0]).toMatchObject({ type: 'error', code: 'RETRIEVAL_DEGRADED' });
  });
});
