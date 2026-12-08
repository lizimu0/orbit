import { describe, expect, it, vi } from 'vitest';
import { DefaultLlmGateway } from './gateway.js';
import {
  type CompletionRequest,
  type CompletionResult,
  type EmbeddingResult,
  type GatewayOptions,
  type ModelRoute,
  type Provider,
  ProviderError,
  type ProviderKind,
  type StreamChunk,
} from './types.js';

/**
 * 网关行为测试。
 *
 * 这是整个平台最需要被测试保护的一段逻辑：重试与降级一旦出错，
 * 表现是「用户看到 500」或「重复计费」，两者都很难在生产里复现。
 */

interface FakeProviderOptions {
  kind: ProviderKind;
  /** 依次抛出的错误；用完后正常返回 */
  failWith?: Array<ProviderError | null>;
  /** 流式：吐几个 token 后抛错 */
  streamFailAfter?: number;
  streamText?: string[];
  latency?: number;
}

function createFakeProvider(options: FakeProviderOptions): Provider & { calls: number } {
  let calls = 0;
  const failures = [...(options.failWith ?? [])];

  const provider = {
    kind: options.kind,
    credentialLabel: `fake:${options.kind}`,
    get calls() {
      return calls;
    },
    async complete(request: CompletionRequest): Promise<CompletionResult> {
      calls += 1;
      const error = failures.shift();
      if (error) throw error;
      return {
        model: request.model,
        text: `reply from ${options.kind}`,
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 100, outputTokens: 50 },
      };
    },
    async *stream(request: CompletionRequest): AsyncIterable<StreamChunk> {
      calls += 1;
      const text = options.streamText ?? ['a', 'b', 'c'];
      const failAfter = options.streamFailAfter;

      for (let index = 0; index < text.length; index += 1) {
        if (failAfter !== undefined && index === failAfter) {
          throw new ProviderError({
            message: 'stream broke',
            kind: 'server',
            provider: options.kind,
            retryable: true,
          });
        }
        yield { type: 'text', delta: text[index] ?? '' };
      }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: text.length } };
      yield { type: 'finish', reason: 'stop' };
      // 避免未使用参数警告
      void request;
    },
    async embed(request: { model: string; input: string[] }): Promise<EmbeddingResult> {
      calls += 1;
      const error = failures.shift();
      if (error) throw error;
      return {
        model: request.model,
        embeddings: request.input.map(() => [0.1, 0.2, 0.3]),
        usage: { inputTokens: 10 },
      };
    },
    async ping(): Promise<boolean> {
      return true;
    },
  };

  return provider as Provider & { calls: number };
}

const RETRYABLE = (kind: ProviderKind): ProviderError =>
  new ProviderError({
    message: 'retryable failure',
    kind: 'server',
    provider: kind,
    retryable: true,
  });

const FATAL = (kind: ProviderKind): ProviderError =>
  new ProviderError({
    message: 'fatal failure',
    kind: 'auth',
    provider: kind,
    retryable: false,
  });

const ROUTE: Record<string, ModelRoute> = {
  test: {
    alias: 'test',
    candidates: [
      { provider: 'openai', model: 'primary', maxRetries: 1, timeoutMs: 5_000 },
      { provider: 'deepseek', model: 'backup', maxRetries: 0, timeoutMs: 5_000 },
    ],
  },
};

function buildGateway(
  providers: Partial<Record<ProviderKind, Provider>>,
  routes: Record<string, ModelRoute> = ROUTE,
  onCall?: (event: unknown) => void,
  options: Pick<GatewayOptions, 'fallbackEnabled' | 'defaultTimeoutMs' | 'priceFor'> = {},
): DefaultLlmGateway {
  return new DefaultLlmGateway({
    routes,
    resolveProvider: (kind) => {
      const provider = providers[kind];
      if (!provider) throw new Error(`no provider for ${kind}`);
      return provider;
    },
    priceFor: () => ({ inputPerMtok: 1, outputPerMtok: 2 }),
    ...(onCall ? { onCall } : {}),
    ...options,
  });
}

const REQUEST = { messages: [{ role: 'user' as const, content: 'hi' }] };

const operations = {
  complete: (gateway: DefaultLlmGateway, signal?: AbortSignal) =>
    gateway.complete('test', REQUEST, signal),
  stream: async (gateway: DefaultLlmGateway, signal?: AbortSignal) => {
    for await (const chunk of gateway.stream('test', REQUEST, signal)) {
      if (chunk.type === 'text') return chunk;
    }
  },
  embed: (gateway: DefaultLlmGateway, signal?: AbortSignal) =>
    gateway.embed('test', ['hi'], { signal }),
};

describe.each(Object.entries(operations))('DefaultLlmGateway.%s 路由控制', (_name, run) => {
  it('主候选没有凭据时仍尝试备用候选', async () => {
    const backup = createFakeProvider({ kind: 'deepseek' });
    const gateway = buildGateway({ deepseek: backup });

    await expect(run(gateway)).resolves.toBeDefined();
    expect(backup.calls).toBe(1);
  });

  it('关闭降级时，凭据解析失败也不会使用备用候选', async () => {
    const backup = createFakeProvider({ kind: 'deepseek' });
    const gateway = buildGateway({ deepseek: backup }, ROUTE, undefined, {
      fallbackEnabled: false,
    });

    await expect(run(gateway)).rejects.toThrow();
    expect(backup.calls).toBe(0);
  });

  it('取消后不会解析凭据或发起调用', async () => {
    const provider = createFakeProvider({ kind: 'openai' });
    const resolveProvider = vi.fn(() => provider);
    const gateway = new DefaultLlmGateway({ routes: ROUTE, resolveProvider });
    const signal = AbortSignal.abort(new Error('stop'));

    await expect(run(gateway, signal)).rejects.toMatchObject({
      kind: 'cancelled',
      retryable: false,
    });
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(provider.calls).toBe(0);
  });
});

describe('DefaultLlmGateway.complete', () => {
  it('主候选成功时不碰备用候选', async () => {
    const primary = createFakeProvider({ kind: 'openai' });
    const backup = createFakeProvider({ kind: 'deepseek' });
    const gateway = buildGateway({ openai: primary, deepseek: backup });

    const result = await gateway.complete('test', REQUEST);

    expect(result.provider).toBe('openai');
    expect(primary.calls).toBe(1);
    expect(backup.calls).toBe(0);
  });

  it('可重试错误先重试同一候选', async () => {
    const primary = createFakeProvider({
      kind: 'openai',
      failWith: [RETRYABLE('openai'), null],
    });
    const backup = createFakeProvider({ kind: 'deepseek' });
    const gateway = buildGateway({ openai: primary, deepseek: backup });

    const result = await gateway.complete('test', REQUEST);

    expect(result.provider).toBe('openai');
    expect(primary.calls).toBe(2);
    expect(backup.calls).toBe(0);
    expect(result.attempts).toBe(2);
  });

  it('重试耗尽后降级到备用候选', async () => {
    // maxRetries=1 意味着 primary 会被调用 2 次（首次 + 1 次重试），都失败
    const primary = createFakeProvider({
      kind: 'openai',
      failWith: [RETRYABLE('openai'), RETRYABLE('openai')],
    });
    const backup = createFakeProvider({ kind: 'deepseek' });
    const gateway = buildGateway({ openai: primary, deepseek: backup });

    const result = await gateway.complete('test', REQUEST);

    expect(result.provider).toBe('deepseek');
    expect(primary.calls).toBe(2);
    expect(backup.calls).toBe(1);
  });

  it('不可重试错误立刻降级，不做无谓重试', async () => {
    const primary = createFakeProvider({ kind: 'openai', failWith: [FATAL('openai')] });
    const backup = createFakeProvider({ kind: 'deepseek' });
    const gateway = buildGateway({ openai: primary, deepseek: backup });

    const result = await gateway.complete('test', REQUEST);

    expect(result.provider).toBe('deepseek');
    // 关键断言：鉴权失败不应该在同一候选上重试
    expect(primary.calls).toBe(1);
  });

  it('所有候选都失败时抛出一个包含全部候选的聚合错误', async () => {
    const primary = createFakeProvider({ kind: 'openai', failWith: [FATAL('openai')] });
    const backup = createFakeProvider({ kind: 'deepseek', failWith: [FATAL('deepseek')] });
    const gateway = buildGateway({ openai: primary, deepseek: backup });

    await expect(gateway.complete('test', REQUEST)).rejects.toThrow(/所有候选模型均失败/);
  });

  it('未配置的别名给出可操作的错误信息', async () => {
    const gateway = buildGateway({});
    await expect(gateway.complete('nonexistent', REQUEST)).rejects.toThrow(/未配置模型路由别名/);
  });

  it('成本按价格表计算', async () => {
    const primary = createFakeProvider({ kind: 'openai' });
    const gateway = buildGateway({ openai: primary });

    const result = await gateway.complete('test', REQUEST);

    // 100 输入 * 1/1e6 + 50 输出 * 2/1e6 = 0.0002
    expect(result.costUsd).toBeCloseTo(0.0002, 8);
  });

  it('每次调用都触发遥测（含失败）', async () => {
    const events: Array<{ error?: unknown; provider: string }> = [];
    const primary = createFakeProvider({ kind: 'openai', failWith: [FATAL('openai')] });
    const backup = createFakeProvider({ kind: 'deepseek' });
    const gateway = buildGateway({ openai: primary, deepseek: backup }, ROUTE, (event) => {
      events.push(event as { error?: unknown; provider: string });
    });

    await gateway.complete('test', REQUEST);

    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events.some((e) => e.error !== undefined)).toBe(true);
  });

  it('遥测回调抛错不影响主流程', async () => {
    const primary = createFakeProvider({ kind: 'openai' });
    const gateway = buildGateway({ openai: primary }, ROUTE, () => {
      throw new Error('telemetry exploded');
    });

    await expect(gateway.complete('test', REQUEST)).resolves.toBeDefined();
  });

  it('候选的 overrides 会覆盖请求参数', async () => {
    const captured: CompletionRequest[] = [];
    const provider = createFakeProvider({ kind: 'openai' });
    const originalComplete = provider.complete.bind(provider);
    provider.complete = async (request: CompletionRequest) => {
      captured.push(request);
      return originalComplete(request);
    };

    const gateway = buildGateway(
      { openai: provider },
      {
        test: {
          alias: 'test',
          candidates: [
            {
              provider: 'openai',
              model: 'primary',
              overrides: { temperature: 0.1, maxTokens: 256 },
            },
          ],
        },
      },
    );

    await gateway.complete('test', { ...REQUEST, temperature: 0.9 });

    expect(captured[0]?.temperature).toBe(0.1);
    expect(captured[0]?.maxTokens).toBe(256);
  });

  it('listAliases 返回已配置的别名', () => {
    const gateway = buildGateway({});
    expect(gateway.listAliases()).toEqual(['test']);
  });

  it('总超时短于候选超时时中止当前调用，且不会重试或降级', async () => {
    const primary = createFakeProvider({ kind: 'openai' });
    const backup = createFakeProvider({ kind: 'deepseek' });
    const complete = vi.spyOn(primary, 'complete').mockImplementation(
      (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const gateway = buildGateway({ openai: primary, deepseek: backup }, ROUTE, undefined, {
      defaultTimeoutMs: 50,
    });

    await expect(
      gateway.complete('test', REQUEST, AbortSignal.timeout(1_000)),
    ).rejects.toMatchObject({
      kind: 'timeout',
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(backup.calls).toBe(0);
  });
});

describe('DefaultLlmGateway.stream', () => {
  it('正常流式输出', async () => {
    const primary = createFakeProvider({ kind: 'openai', streamText: ['x', 'y'] });
    const gateway = buildGateway({ openai: primary });

    const chunks: StreamChunk[] = [];
    for await (const chunk of gateway.stream('test', REQUEST)) {
      chunks.push(chunk);
    }

    const text = chunks
      .filter((c): c is { type: 'text'; delta: string } => c.type === 'text')
      .map((c) => c.delta)
      .join('');
    expect(text).toBe('xy');
  });

  it('未输出任何 token 就失败时可以降级到备用候选', async () => {
    const primary = createFakeProvider({ kind: 'openai', streamFailAfter: 0, streamText: ['a'] });
    const backup = createFakeProvider({ kind: 'deepseek', streamText: ['safe'] });
    const gateway = buildGateway({ openai: primary, deepseek: backup });

    const chunks: StreamChunk[] = [];
    for await (const chunk of gateway.stream('test', REQUEST)) {
      chunks.push(chunk);
    }

    const text = chunks
      .filter((c): c is { type: 'text'; delta: string } => c.type === 'text')
      .map((c) => c.delta)
      .join('');
    expect(text).toBe('safe');
  });

  it('已经输出 token 后失败时抛错，不降级（避免重复内容）', async () => {
    const primary = createFakeProvider({
      kind: 'openai',
      streamFailAfter: 2,
      streamText: ['a', 'b', 'c'],
    });
    const backup = createFakeProvider({ kind: 'deepseek', streamText: ['x'] });
    const gateway = buildGateway({ openai: primary, deepseek: backup });

    const received: string[] = [];
    await expect(
      (async () => {
        for await (const chunk of gateway.stream('test', REQUEST)) {
          if (chunk.type === 'text') received.push(chunk.delta);
        }
      })(),
    ).rejects.toThrow();

    // 已经吐出去的 'a','b' 保留，但不能追加 backup 的内容
    expect(received).toEqual(['a', 'b']);
    expect(backup.calls).toBe(0);
  });

  it('流式块带上 alias/provider/model 元信息', async () => {
    const primary = createFakeProvider({ kind: 'openai', streamText: ['q'] });
    const gateway = buildGateway({ openai: primary });

    const chunks: Array<Record<string, unknown>> = [];
    for await (const chunk of gateway.stream('test', REQUEST)) {
      chunks.push(chunk as Record<string, unknown>);
    }

    expect(chunks[0]?.alias).toBe('test');
    expect(chunks[0]?.provider).toBe('openai');
    expect(chunks[0]?.model).toBe('primary');
  });
});

describe('DefaultLlmGateway.embed', () => {
  it('返回嵌入与成本', async () => {
    const provider = createFakeProvider({ kind: 'openai' });
    let rate: number | undefined = 2;
    const gateway = buildGateway(
      { openai: provider },
      {
        embed: {
          alias: 'embed',
          candidates: [{ provider: 'openai', model: 'text-embedding-3-small' }],
        },
      },
      undefined,
      { priceFor: () => ({ embeddingPerMtok: rate }) },
    );

    const result = await gateway.embed('embed', ['hello', 'world']);

    expect(result.embeddings).toHaveLength(2);
    expect(result).toMatchObject({ provider: 'openai', priced: true, costUsd: 0.00002 });
    rate = 0;
    await expect(gateway.embed('embed', ['hi'])).resolves.toMatchObject({
      priced: true,
      costUsd: 0,
    });
    rate = undefined;
    await expect(gateway.embed('embed', ['hi'])).resolves.toMatchObject({
      priced: false,
      costUsd: 0,
    });
  });

  it('主候选不可用（如 Anthropic 无嵌入）时切到备用', async () => {
    const anthropic = createFakeProvider({
      kind: 'anthropic',
      failWith: [
        new ProviderError({
          message: 'no embeddings',
          kind: 'invalid_request',
          provider: 'anthropic',
          retryable: false,
        }),
      ],
    });
    const openai = createFakeProvider({ kind: 'openai' });
    const gateway = buildGateway(
      { anthropic, openai },
      {
        embed: {
          alias: 'embed',
          candidates: [
            { provider: 'anthropic', model: 'x' },
            { provider: 'openai', model: 'text-embedding-3-small' },
          ],
        },
      },
    );

    const result = await gateway.embed('embed', ['hi']);

    expect(anthropic.calls).toBe(1);
    expect(result.provider).toBe('openai');
    expect(result.embeddings).toHaveLength(1);
  });
});

describe('退避策略', () => {
  it('重试之间有延迟（不是立即疯狂重试）', async () => {
    vi.useFakeTimers();
    try {
      const primary = createFakeProvider({ kind: 'openai', failWith: [RETRYABLE('openai'), null] });
      const gateway = buildGateway({ openai: primary });

      const promise = gateway.complete('test', REQUEST);
      // 第一次失败后应进入退避等待
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(promise).resolves.toBeDefined();
      expect(primary.calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['complete', 'embed'] as const)('%s 退避期间取消会立即停止后续调用', async (name) => {
    vi.useFakeTimers();
    try {
      const error = new ProviderError({
        message: 'retry later',
        kind: 'rate_limit',
        provider: 'openai',
        retryable: true,
        retryAfterMs: 60_000,
      });
      const primary = createFakeProvider({ kind: 'openai', failWith: [error] });
      const backup = createFakeProvider({ kind: 'deepseek' });
      const gateway = buildGateway({ openai: primary, deepseek: backup });
      const controller = new AbortController();
      const outcome = operations[name](gateway, controller.signal).then(
        () => 'succeeded',
        (failure: unknown) => failure,
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(primary.calls).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await expect(outcome).resolves.toMatchObject({ kind: 'cancelled', retryable: false });

      expect(backup.calls).toBe(0);
      expect(primary.calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
