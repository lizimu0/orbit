import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider, StreamChunk } from '../types.js';
import { AnthropicProvider } from './anthropic.js';
import { OpenAiCompatProvider } from './openai-compat.js';

const credentials = { apiKey: 'fixture', credentialLabel: 'test' };
const openai = new OpenAiCompatProvider({
  ...credentials,
  kind: 'openai',
  baseUrl: 'https://fixture.invalid',
});
const anthropic = new AnthropicProvider(credentials);
const request = { model: 'fixture', messages: [] };

function openAiFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}`;
}

function anthropicFrame(type: string, payload: object = {}): string {
  return `event: ${type}\r\ndata: ${JSON.stringify({ type, ...payload })}`;
}

const openAiText = openAiFrame({ choices: [{ delta: { content: '正文' } }] });
const anthropicText = anthropicFrame('content_block_delta', {
  delta: { type: 'text_delta', text: '正文' },
});

function serveFrames(frames: string[], keepOpen = false) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
      if (!keepOpen) controller.close();
    },
    cancel,
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
  return { body, cancel };
}

async function collect(provider: Provider, signal?: AbortSignal) {
  const chunks: StreamChunk[] = [];
  for await (const chunk of provider.stream(request, signal)) chunks.push(chunk);
  return chunks;
}

afterEach(() => vi.unstubAllGlobals());

describe.each([
  { provider: openai, text: openAiText, end: 'data: [DONE]' },
  { provider: anthropic, text: anthropicText, end: anthropicFrame('message_stop') },
])('$provider.kind 读流生命周期', ({ provider, text, end }) => {
  it('部分正文后 EOF 会报告上游中断', async () => {
    const { body } = serveFrames([text]);
    const it = provider.stream(request)[Symbol.asyncIterator]();
    expect((await it.next()).value).toEqual({ type: 'text', delta: '正文' });
    await expect(it.next()).rejects.toMatchObject({
      name: 'ProviderError',
      kind: 'network',
      provider: provider.kind,
    });
    expect(body.locked).toBe(false);
  });

  it('收到协议结束帧时立即关闭 reader', async () => {
    const { body, cancel } = serveFrames([`${text}\r\n`, `\r\n${end}\r\n\r\n`], true);
    const chunks = await collect(provider, AbortSignal.timeout(500));
    expect(chunks).toContainEqual({ type: 'text', delta: '正文' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  }, 1500);

  it('消费方提前 break 会取消剩余响应体并释放锁', async () => {
    const { body, cancel } = serveFrames([`${text}\n\n${text}`], true);
    for await (const chunk of provider.stream(request)) {
      expect(chunk.type).toBe('text');
      break;
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it('等待读取时取消也会释放锁', async () => {
    const { body, cancel } = serveFrames([`${text}\n\n`], true);
    const controller = new AbortController();
    const it = provider.stream(request, controller.signal)[Symbol.asyncIterator]();
    await it.next();
    const waiting = it.next();
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  }, 1500);
});

it('OpenAI 的 finish_reason 后仍读取 EOF 残帧中的 usage', async () => {
  serveFrames([
    `${openAiFrame({ choices: [{ finish_reason: 'length' }] })}\n\n`,
    openAiFrame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }),
  ]);
  expect(await collect(openai)).toEqual([
    { type: 'finish', reason: 'length' },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } },
  ]);
});

it('Anthropic 在同一条 EOF 残帧保留 stop_reason 和 usage', async () => {
  serveFrames([
    `${anthropicFrame('message_start', { message: { usage: { input_tokens: 8 } } })}\r\n\r\n`,
    anthropicFrame('message_delta', {
      delta: { stop_reason: 'max_tokens' },
      usage: { output_tokens: 3 },
    }),
  ]);
  expect(await collect(anthropic)).toEqual([
    { type: 'usage', usage: { inputTokens: 8, outputTokens: 3 } },
    { type: 'finish', reason: 'length' },
  ]);
});
