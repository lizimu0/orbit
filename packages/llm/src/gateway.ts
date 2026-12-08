/**
 * 网关实现：路由解析 + 重试/降级 + 用量核算 + 遥测。
 *
 * 这是整个平台最核心的一段逻辑。业务层只调用 `gateway.complete('smart', ...)`，
 * 完全不知道背后是 [OI] 还是 [V] 还是本地模型。
 *
 * 失败处理策略（重要）：
 *   - 可重试错误（429 / 5xx / 超时 / 网络）→ 指数退避 + 抖动，同一候选重试；
 *   - 不可重试错误（401 / 400 / 内容过滤）→ 立刻换下一个候选（降级）；
 *   - 所有候选都失败 → 抛最后一个错误，由上层决定是否降级到「无模型」路径。
 */

import {
  computeCompletionCost,
  DEFAULT_PRICES,
  embeddingPricingVerdict,
  priceKey,
} from './pricing.js';
import {
  type CallTelemetry,
  type CompletionRequest,
  type EmbeddingResult,
  type GatewayCompletion,
  type GatewayOptions,
  type LlmGateway,
  type ModelPricing,
  type Provider,
  ProviderError,
  type ProviderKind,
  type RouteCandidate,
  type StreamChunk,
  type TokenUsage,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const BASE_BACKOFF_MS = 400;

/** 指数退避 + 全抖动，避免重试风暴 */
function backoffDelay(attempt: number): number {
  const exp = BASE_BACKOFF_MS * 2 ** (attempt - 1);
  return Math.floor(Math.random() * exp);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function stoppedError(signal: AbortSignal, provider: ProviderKind): ProviderError {
  const timeout = signal.reason instanceof Error && signal.reason.name === 'TimeoutError';
  return new ProviderError({
    message: timeout ? '模型请求超时' : '模型请求被取消',
    kind: timeout ? 'timeout' : 'cancelled',
    provider,
    retryable: timeout,
    cause: signal.reason,
  });
}

function assertRequestActive(
  signal: AbortSignal | undefined,
  provider: ProviderKind,
  error?: unknown,
): void {
  if (signal?.aborted) throw stoppedError(signal, provider);
  if (error instanceof ProviderError && error.kind === 'cancelled') throw error;
}

async function waitForRetry(
  error: unknown,
  attempt: number,
  maxRetries: number,
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (!(error instanceof ProviderError) || !error.retryable || attempt >= maxRetries) return false;
  const delay = error.retryAfterMs ?? backoffDelay(attempt + 1);
  if (Date.now() + delay >= deadline) return false;
  await sleep(delay, signal);
  return true;
}

function describeError(error: unknown): { kind: ProviderError['kind']; message: string } {
  if (error instanceof ProviderError) return { kind: error.kind, message: error.message };
  return { kind: 'unknown', message: error instanceof Error ? error.message : String(error) };
}

/** 按权重挑一个候选；权重为 0 的跳过 */
function pickWeighted(candidates: RouteCandidate[]): RouteCandidate | undefined {
  const pool = candidates.filter((c) => (c.weight ?? 1) > 0);
  if (pool.length === 0) return undefined;
  const total = pool.reduce((sum, c) => sum + (c.weight ?? 1), 0);
  let roll = Math.random() * total;
  for (const candidate of pool) {
    roll -= candidate.weight ?? 1;
    if (roll <= 0) return candidate;
  }
  return pool[pool.length - 1];
}

export class DefaultLlmGateway implements LlmGateway {
  private readonly options: GatewayOptions;
  private readonly routes: Map<string, RouteCandidate[]>;

  constructor(options: GatewayOptions) {
    this.options = options;
    this.routes = new Map(
      Object.entries(options.routes).map(([alias, route]) => [alias, route.candidates]),
    );
  }

  listAliases(): string[] {
    return [...this.routes.keys()].sort();
  }

  /** 运行时替换路由（从 DB 加载租户自定义路由时用） */
  setRoutes(routes: Record<string, { alias: string; candidates: RouteCandidate[] }>): void {
    this.routes.clear();
    for (const [alias, route] of Object.entries(routes)) {
      this.routes.set(alias, route.candidates);
    }
  }

  private candidatesFor(alias: string): RouteCandidate[] {
    const candidates = this.routes.get(alias);
    if (!candidates || candidates.length === 0) {
      throw new ProviderError({
        message: `未配置模型路由别名 "${alias}"。可用别名：${this.listAliases().join(', ') || '(空)'}`,
        kind: 'invalid_request',
        provider: 'openai',
        retryable: false,
      });
    }
    return this.options.fallbackEnabled === false ? candidates.slice(0, 1) : candidates;
  }

  private async pricingFor(provider: ProviderKind, model: string): Promise<ModelPricing | null> {
    const fromDb = await this.options.priceFor?.(provider, model);
    if (fromDb) return fromDb;
    return DEFAULT_PRICES[priceKey(provider, model)] ?? null;
  }

  private emit(event: CallTelemetry): void {
    try {
      this.options.onCall?.(event);
    } catch {
      // 遥测失败绝不影响主流程
    }
  }

  /**
   * 单个候选的重试循环：最多 maxRetries+1 次调用。
   *
   * `attemptStart` 是全局尝试计数的起点（跨候选连续编号，便于遥测对齐），
   * 返回值里的 `attempts` 是本候选实际消耗的次数，调用方负责累加。
   */
  private async runCandidateAttempts(params: {
    alias: string;
    candidate: RouteCandidate;
    provider: Provider;
    request: Omit<CompletionRequest, 'model'>;
    signal: AbortSignal;
    deadline: number;
    startedAt: number;
    attemptStart: number;
  }): Promise<
    | { ok: true; completion: GatewayCompletion; attempts: number }
    | { ok: false; error: unknown; attempts: number }
  > {
    const { alias, candidate, provider, request, signal, deadline } = params;
    const maxRetries = candidate.maxRetries ?? 1;
    let attemptCounter = params.attemptStart;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      assertRequestActive(signal, candidate.provider);
      attemptCounter += 1;
      const callStartedAt = Date.now();
      const attemptSignal =
        candidate.timeoutMs === undefined ? signal : withTimeout(candidate.timeoutMs, signal);

      try {
        const payload: CompletionRequest = {
          ...request,
          model: candidate.model,
          ...(candidate.overrides ?? {}),
        };

        const result = await provider.complete(payload, attemptSignal);
        assertRequestActive(attemptSignal, candidate.provider);
        const pricing = await this.pricingFor(candidate.provider, result.model);
        assertRequestActive(signal, candidate.provider);
        const costUsd = computeCompletionCost(result.usage, pricing);
        const latencyMs = Date.now() - callStartedAt;

        this.emit({
          alias,
          provider: candidate.provider,
          model: result.model,
          attempt: attemptCounter,
          latencyMs,
          usage: result.usage,
          costUsd,
          streamed: false,
        });

        return {
          ok: true,
          attempts: attemptCounter - params.attemptStart,
          completion: {
            ...result,
            alias,
            provider: candidate.provider,
            credentialLabel: provider.credentialLabel,
            costUsd,
            attempts: attemptCounter,
            latencyMs: Date.now() - params.startedAt,
          },
        };
      } catch (error) {
        const failure = attemptSignal.aborted
          ? stoppedError(attemptSignal, candidate.provider)
          : error;
        lastError = failure;
        const latencyMs = Date.now() - callStartedAt;
        const described = describeError(failure);
        this.emit({
          alias,
          provider: candidate.provider,
          model: candidate.model,
          attempt: attemptCounter,
          latencyMs,
          error: described,
          streamed: false,
        });

        assertRequestActive(signal, candidate.provider, failure);

        if (!(await waitForRetry(failure, attempt, maxRetries, deadline, signal))) break;
      }
    }

    return {
      ok: false,
      attempts: attemptCounter - params.attemptStart,
      // 内层循环走完仍失败：把最后一次错误带出去，由调用方决定降级
      error: lastError,
    };
  }

  /**
   * 主流程：遍历候选，每个候选内做重试。
   * 返回第一个成功的结果，并带上真实用量与成本。
   */
  async complete(
    alias: string,
    request: Omit<CompletionRequest, 'model'>,
    signal?: AbortSignal,
  ): Promise<GatewayCompletion> {
    const startedAt = Date.now();
    const candidates = this.candidatesFor(alias);
    const overallTimeout = this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = startedAt + overallTimeout;
    // 从解析凭据到重试都使用同一个总预算。候选超时可以进一步缩短单次请求。
    const requestSignal = withTimeout(overallTimeout, signal);

    let lastError: unknown;
    let attemptCounter = 0;

    for (const candidate of candidates) {
      assertRequestActive(requestSignal, candidate.provider);
      let provider: Provider;
      try {
        provider = await this.options.resolveProvider(candidate.provider);
      } catch (error) {
        assertRequestActive(requestSignal, candidate.provider, error);
        lastError = error;
        continue;
      }

      const outcome = await this.runCandidateAttempts({
        alias,
        candidate,
        provider,
        request,
        signal: requestSignal,
        deadline,
        startedAt,
        attemptStart: attemptCounter,
      });
      attemptCounter += outcome.attempts;

      if (outcome.ok) return outcome.completion;
      lastError = outcome.error;
    }

    // 全部失败：包装成统一错误，带上「试过哪些候选」便于排障
    const tried = candidates.map((c) => `${c.provider}:${c.model}`).join(' → ');
    if (lastError instanceof ProviderError) {
      throw new ProviderError({
        message: `所有候选模型均失败（${tried}）：${lastError.message}`,
        kind: lastError.kind,
        provider: lastError.provider,
        retryable: lastError.retryable,
        ...(lastError.statusCode !== undefined ? { statusCode: lastError.statusCode } : {}),
        cause: lastError,
      });
    }
    throw new ProviderError({
      message: `所有候选模型均失败（${tried}）`,
      kind: 'unknown',
      provider: 'openai',
      retryable: false,
      cause: lastError,
    });
  }

  /**
   * 流式：在首个文本或工具增量输出前可以降级。
   * 一旦开始吐 token 就不能再切候选（否则用户会看到重复内容），
   * 中途失败直接把错误抛给上层，由前端决定是否重试整轮。
   */
  async *stream(
    alias: string,
    request: Omit<CompletionRequest, 'model'>,
    signal?: AbortSignal,
  ): AsyncIterable<
    StreamChunk & { alias: string; provider: ProviderKind; model: string; credentialLabel: string }
  > {
    const candidates = this.candidatesFor(alias);
    let lastError: unknown;

    for (const candidate of candidates) {
      assertRequestActive(signal, candidate.provider);
      /**
       * ⚠️ resolveProvider 必须放在 try 内（P1-9）。
       *
       *   它在候选缺少凭据 / BYO 密钥解密失败时会抛错。
       *   早期这一行在 try 之外：**候选 1 缺 key 就直接抛给调用方，
       *   根本不会尝试候选 2** —— 配了 fallback 也等于没配。
       *
       *   而"主供应商没配 key、备用配了"是部署时非常常见的状态。
       */
      let provider: Provider;
      try {
        provider = await this.options.resolveProvider(candidate.provider);
      } catch (error) {
        assertRequestActive(signal, candidate.provider, error);
        lastError = error;
        continue;
      }
      assertRequestActive(signal, candidate.provider);
      const payload: CompletionRequest = {
        ...request,
        model: candidate.model,
        ...(candidate.overrides ?? {}),
      };
      const startedAt = Date.now();
      const usageAccumulator: TokenUsage = { inputTokens: 0, outputTokens: 0 };
      let emitted = false;

      try {
        const iterator = provider.stream(payload, signal);
        for await (const chunk of iterator) {
          assertRequestActive(signal, candidate.provider);
          if (chunk.type === 'usage') {
            // 有的供应商先给 0 后给真实值，取最大，避免被覆盖成 0
            usageAccumulator.inputTokens = Math.max(
              usageAccumulator.inputTokens,
              chunk.usage.inputTokens,
            );
            usageAccumulator.outputTokens = Math.max(
              usageAccumulator.outputTokens,
              chunk.usage.outputTokens,
            );
            if (chunk.usage.cachedInputTokens !== undefined) {
              usageAccumulator.cachedInputTokens = chunk.usage.cachedInputTokens;
            }
          }
          if (chunk.type === 'text' || chunk.type === 'tool_call') emitted = true;
          yield {
            ...chunk,
            alias,
            provider: candidate.provider,
            model: candidate.model,
            credentialLabel: provider.credentialLabel,
          };
        }

        assertRequestActive(signal, candidate.provider);
        const pricing = await this.pricingFor(candidate.provider, candidate.model);
        this.emit({
          alias,
          provider: candidate.provider,
          model: candidate.model,
          attempt: 1,
          latencyMs: Date.now() - startedAt,
          usage: usageAccumulator,
          costUsd: computeCompletionCost(usageAccumulator, pricing),
          streamed: true,
        });
        return;
      } catch (error) {
        lastError = error;
        this.emit({
          alias,
          provider: candidate.provider,
          model: candidate.model,
          attempt: 1,
          latencyMs: Date.now() - startedAt,
          error: describeError(error),
          streamed: true,
        });

        assertRequestActive(signal, candidate.provider, error);
        // 已经开始输出就不能换候选了
        if (emitted) throw error;
        // 未输出任何内容 → 可以安全降级到下一个候选
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new ProviderError({
          message: `所有候选模型均失败（流式）`,
          kind: 'unknown',
          provider: 'openai',
          retryable: false,
        });
  }

  async embed(
    alias: string,
    input: string[],
    options?: {
      signal?: AbortSignal;
      /**
       * 目标维度。
       *
       * 为什么需要：平台向量列固定 `vector(1536)`（ADR-013），
       * 而不同供应商的 embedding 模型维度各异（1024 / 1536 / 3072 / 3584）。
       * 支持降维的模型（OpenAI、部分兼容实现）可通过该参数对齐；
       * 不支持降维的模型会返回原始维度，由调用方校验并报错。
       *
       * 此前这个参数在 gateway 层被丢弃（provider 支持但没往下传），
       * 导致非 1536 维模型写入必然失败。
       */
      dimensions?: number;
    },
  ): Promise<EmbeddingResult & { provider: ProviderKind; costUsd: number; priced: boolean }> {
    const candidates = this.candidatesFor(alias);
    const overallTimeout = this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + overallTimeout;
    const requestSignal = withTimeout(overallTimeout, options?.signal);
    let lastError: unknown;

    for (const candidate of candidates) {
      assertRequestActive(requestSignal, candidate.provider);
      /**
       * resolveProvider 同样要放在 try 内（与 complete/stream 一致）：
       * 候选缺凭据时应降级而不是直接抛。
       */
      let provider: Provider;
      try {
        provider = await this.options.resolveProvider(candidate.provider);
      } catch (error) {
        assertRequestActive(requestSignal, candidate.provider, error);
        lastError = error;
        continue;
      }

      /**
       * ⚠️ **embed 必须有自己的重试循环（P1-9）。**
       *
       *   早期 catch 里只有 `if (!isRetryable) continue` —— 可重试的错误
       *   直接落到循环末尾，**换下一个候选**，而候选通常只有 1 个（embed 别名）。
       *   于是走完循环就抛错：
       *     - 路由里配的 `maxRetries: 2` 从未生效
       *     - 一次 429/503 就让整篇文档入库失败（且要重新付 embedding 费用）
       *
       *   实测：SiliconFlow 偶发 429 时，文档直接 FAILED。
       */
      const maxRetries = candidate.maxRetries ?? 2;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        assertRequestActive(requestSignal, candidate.provider);
        const attemptSignal =
          candidate.timeoutMs === undefined
            ? requestSignal
            : withTimeout(candidate.timeoutMs, requestSignal);
        try {
          const result = await provider.embed(
            {
              model: candidate.model,
              input,
              ...(options?.dimensions ? { dimensions: options.dimensions } : {}),
            },
            attemptSignal,
          );
          assertRequestActive(attemptSignal, candidate.provider);
          const pricing = await this.pricingFor(candidate.provider, result.model);
          assertRequestActive(requestSignal, candidate.provider);
          /**
           * ⚠️ **必须把"是否定价"与"成本"作为同一个结论返回（P2-2）。**
           *
           *   `computeEmbeddingCost` 在「价格表没配这个模型」时也返回 0，
           *   与「模型真的免费」无法区分。调用方若一律标 `priced: true`，
           *   配置缺失就会被伪装成"零成本已核算"：看板显示没花钱、
           *   账单不发超额费，而平台实际在垫付。
           *
           *   这里用 `embeddingPricingVerdict` 把两者绑成一个值 ——
           *   调用方拿到的 `verdict` 无法只取成本而丢掉定价标记。
           */
          const verdict = embeddingPricingVerdict(result.usage.inputTokens, pricing);
          const costUsd = verdict.costUsd;
          this.emit({
            alias,
            provider: candidate.provider,
            model: result.model,
            attempt: attempt + 1,
            latencyMs: 0,
            usage: { inputTokens: result.usage.inputTokens, outputTokens: 0 },
            costUsd,
            streamed: false,
          });
          return { ...result, provider: candidate.provider, costUsd, priced: verdict.priced };
        } catch (error) {
          const failure = attemptSignal.aborted
            ? stoppedError(attemptSignal, candidate.provider)
            : error;
          assertRequestActive(requestSignal, candidate.provider, failure);
          lastError = failure;

          if (!(await waitForRetry(failure, attempt, maxRetries, deadline, requestSignal))) break;
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new ProviderError({
          message: '所有候选嵌入模型均失败',
          kind: 'unknown',
          provider: 'openai',
          retryable: false,
        });
  }
}

export { pickWeighted };
