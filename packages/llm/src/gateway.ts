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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryable(error: unknown): boolean {
  return error instanceof ProviderError && error.retryable;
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
    return candidates;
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
    signal?: AbortSignal;
    perCallTimeout: number;
    deadline: number;
    startedAt: number;
    attemptStart: number;
  }): Promise<
    | { ok: true; completion: GatewayCompletion; attempts: number }
    | { ok: false; error: unknown; attempts: number }
  > {
    const { alias, candidate, provider, request, signal, perCallTimeout, deadline } = params;
    const maxRetries = candidate.maxRetries ?? 1;
    let attemptCounter = params.attemptStart;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attemptCounter += 1;
      const callStartedAt = Date.now();

      try {
        const payload: CompletionRequest = {
          ...request,
          model: candidate.model,
          ...(candidate.overrides ?? {}),
        };

        const timeoutSignal = AbortSignal.timeout(perCallTimeout);
        const composed = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

        const result = await provider.complete(payload, composed);
        const pricing = await this.pricingFor(candidate.provider, result.model);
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
        lastError = error;
        const latencyMs = Date.now() - callStartedAt;
        const described = describeError(error);
        this.emit({
          alias,
          provider: candidate.provider,
          model: candidate.model,
          attempt: attemptCounter,
          latencyMs,
          error: described,
          streamed: false,
        });

        // 不可重试 → 跳出内层循环，换下一个候选（降级）
        if (!isRetryable(error)) break;

        // 可重试且还有剩余次数 → 退避后重试
        if (attempt < maxRetries) {
          const retryAfter =
            error instanceof ProviderError && error.retryAfterMs ? error.retryAfterMs : undefined;
          const delay = retryAfter ?? backoffDelay(attempt + 1);
          if (Date.now() + delay >= deadline) break;
          await sleep(delay);
        }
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

    let lastError: unknown;
    let attemptCounter = 0;

    for (const candidate of candidates) {
      if (Date.now() >= deadline) break;

      const provider = await this.options.resolveProvider(candidate.provider);
      const perCallTimeout = candidate.timeoutMs ?? Math.max(deadline - Date.now(), 1_000);

      const outcome = await this.runCandidateAttempts({
        alias,
        candidate,
        provider,
        request,
        signal,
        perCallTimeout,
        deadline,
        startedAt,
        attemptStart: attemptCounter,
      });
      attemptCounter += outcome.attempts;

      if (outcome.ok) return outcome.completion;
      lastError = outcome.error;

      if (this.options.fallbackEnabled === false) break;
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
   * 流式：只在**建立连接**阶段重试/降级。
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
        lastError = error;
        continue;
      }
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

        // 已经开始输出就不能换候选了
        if (emitted) throw error;
        if (this.options.fallbackEnabled === false) throw error;
        if (signal?.aborted) throw error;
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
  ): Promise<EmbeddingResult & { costUsd: number; priced: boolean }> {
    const candidates = this.candidatesFor(alias);
    let lastError: unknown;

    for (const candidate of candidates) {
      /**
       * resolveProvider 同样要放在 try 内（与 complete/stream 一致）：
       * 候选缺凭据时应降级而不是直接抛。
       */
      let provider: Awaited<ReturnType<typeof this.options.resolveProvider>>;
      try {
        provider = await this.options.resolveProvider(candidate.provider);
      } catch (error) {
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
        try {
          const result = await provider.embed(
            {
              model: candidate.model,
              input,
              ...(options?.dimensions ? { dimensions: options.dimensions } : {}),
            },
            options?.signal,
          );
          const pricing = await this.pricingFor(candidate.provider, result.model);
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
          return { ...result, costUsd, priced: verdict.priced };
        } catch (error) {
          lastError = error;

          // 不可重试（如 anthropic 明确不支持嵌入）→ 换下一个候选
          if (!isRetryable(error)) break;

          // 还有次数 → 退避后重试同一个候选
          if (attempt < maxRetries) {
            const retryAfter =
              error instanceof ProviderError && error.retryAfterMs ? error.retryAfterMs : undefined;
            await sleep(retryAfter ?? backoffDelay(attempt + 1)).catch(() => undefined);
          }
          // 次数用尽 → 换下一个候选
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
