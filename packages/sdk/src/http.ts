/**
 * SDK 的 HTTP 客户端。
 *
 * 为什么自己写而不引入 axios/got：
 *   1. 零依赖是 SDK 的重要卖点（用户不该为调用我们的 API 而装 20 个包）；
 *   2. 我们只需要「重试 + 超时 + 错误归一化」这一小撮能力，
 *      通用库为这些功能付出的体积不值得。
 *
 * 关键设计：
 *   - **只对幂等错误重试**：429/5xx/网络错误重试，4xx 立即失败。
 *     盲目重试 4xx 只会让用户等更久才看到真正的错误。
 *   - **指数退避 + 抖动**：避免客户端集体重试打爆服务端。
 *   - **遵循 Retry-After**：服务端比客户端更清楚该等多久。
 *   - **超时用 AbortSignal**：Node 18+ 原生支持，不需要额外依赖。
 */

export interface OrbitClientOptions {
  /** API 基地址，如 https://api.orbit.dev（不含 /v1） */
  baseUrl: string;
  /** API Key：orb_sk_xxx */
  apiKey?: string;
  /** 自定义 fetch（测试/自定义运行时用） */
  fetch?: typeof fetch;
  /** 单次请求超时，默认 30s。流式请求的每次读取另有超时。 */
  timeoutMs?: number;
  /** 最大重试次数（不含首次），默认 2 */
  maxRetries?: number;
  /** 自定义日志钩子，用于排查 */
  onDebug?: (event: {
    method: string;
    path: string;
    status: number;
    attempt: number;
    durationMs: number;
  }) => void;
}

/** 归一化后的 API 错误 */
export class OrbitApiError extends Error {
  /** 稳定的机器可读错误码，如 QUOTA_EXCEEDED */
  readonly code: string;
  readonly status: number;
  readonly details: unknown;
  readonly requestId: string | null;

  constructor(params: {
    code: string;
    message: string;
    status: number;
    details?: unknown;
    requestId?: string | null;
  }) {
    super(params.message);
    this.name = 'OrbitApiError';
    this.code = params.code;
    this.status = params.status;
    this.details = params.details;
    this.requestId = params.requestId ?? null;
  }
}

/** 网络层错误（请求没到服务端，或连接中断） */
export class OrbitNetworkError extends Error {
  override readonly cause: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'OrbitNetworkError';
    this.cause = cause;
  }
}

interface RequestSpec {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
  /** 是否可安全重试（GET/PUT/DELETE 天然幂等；POST 需要调用方判断） */
  idempotent?: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 500;

function backoffDelay(attempt: number): number {
  // 全抖动：随机分布在 [0, base * 2^(attempt-1)]
  return Math.floor(Math.random() * BASE_BACKOFF_MS * 2 ** (attempt - 1));
}

function isRetryableStatus(status: number): boolean {
  // 429 限流、500+ 服务端错误
  return status === 429 || status >= 500;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class HttpClient {
  private readonly options: OrbitClientOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OrbitClientOptions) {
    this.options = options;
    this.fetchImpl = options.fetch ?? fetch;
  }

  private buildUrl(path: string, query?: RequestSpec['query']): string {
    const base = this.options.baseUrl.replace(/\/+$/, '');
    const url = new URL(`${base}/v1${path.startsWith('/') ? path : `/${path}`}`);

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'orbit-sdk/0.1.0',
      ...extra,
    };
    if (this.options.apiKey) {
      headers.authorization = `Bearer ${this.options.apiKey}`;
    }
    return headers;
  }

  /**
   * 单次 HTTP 交换：发请求、记 debug、解析响应。
   *
   * 只在**传输层**失败时抛错（网络错误 / AbortError）；
   * HTTP 错误以 outcome 返回，由 request 决定是否重试 ——
   * 因为重试与否依赖 attempt/maxRetries/retryable，单次交换不该知道这些。
   */
  private async sendOnce<T>(
    spec: RequestSpec,
    url: string,
    timeoutMs: number,
    attempt: number,
  ): Promise<{ ok: true; value: T } | { ok: false; error: OrbitApiError; retryAfterMs?: number }> {
    const startedAt = Date.now();

    // 每次尝试都用新的超时信号：复用会被上一次的超时污染
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = spec.signal ? AbortSignal.any([spec.signal, timeoutSignal]) : timeoutSignal;

    const response = await this.fetchImpl(url, {
      method: spec.method,
      headers: this.buildHeaders(
        spec.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      ),
      ...(spec.body !== undefined ? { body: JSON.stringify(spec.body) } : {}),
      signal,
    });

    this.options.onDebug?.({
      method: spec.method ?? 'GET',
      path: spec.path,
      status: response.status,
      attempt,
      durationMs: Date.now() - startedAt,
    });

    if (response.ok) {
      // 204 无 body
      if (response.status === 204) return { ok: true, value: undefined as T };
      const text = await response.text();
      return { ok: true, value: (text.length > 0 ? JSON.parse(text) : undefined) as T };
    }

    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after')) ?? undefined;
    return { ok: false, error: await this.parseError(response), retryAfterMs };
  }

  /**
   * 传输层错误的分类处置：返回 'retry' 表示已完成退避等待、可以重试；
   * 否则抛出应该交给调用方的错误。
   */
  private async handleTransportError(
    error: unknown,
    ctx: {
      spec: RequestSpec;
      retryable: boolean;
      attempt: number;
      maxRetries: number;
      timeoutMs: number;
    },
  ): Promise<'retry'> {
    // 用户主动中止：不重试，原样抛出
    if (error instanceof DOMException && error.name === 'AbortError') {
      if (ctx.spec.signal?.aborted) throw error;
      // 超时（不是用户中止）：当作可重试。
      // 非幂等请求不重试：超时时服务端可能已经处理了
      const timeoutError = new OrbitNetworkError(`请求超时（${ctx.timeoutMs}ms）`);
      if (ctx.retryable && ctx.attempt <= ctx.maxRetries) {
        await sleep(backoffDelay(ctx.attempt), ctx.spec.signal);
        return 'retry';
      }
      throw timeoutError;
    }

    // API 错误：已经决定不重试的，直接抛
    if (error instanceof OrbitApiError) throw error;

    // 网络层错误 → 可重试。
    // 非幂等请求不重试：连接断开时服务端可能已收到并处理
    const networkError = new OrbitNetworkError(
      `网络请求失败：${error instanceof Error ? error.message : String(error)}`,
      error,
    );
    if (ctx.retryable && ctx.attempt <= ctx.maxRetries) {
      await sleep(backoffDelay(ctx.attempt), ctx.spec.signal);
      return 'retry';
    }
    throw networkError;
  }

  /**
   * 发起请求并解析 JSON。
   *
   * 重试策略：
   *   - 可重试状态码（429/5xx）→ 退避后重试，遵循 Retry-After
   *   - 网络错误 → 重试（除非被 abort）
   *   - 4xx → 立即失败（重试也不会变好）
   */
  async request<T>(spec: RequestSpec): Promise<T> {
    const maxRetries = this.options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const url = this.buildUrl(spec.path, spec.query);

    // 幂等判定：决定「失败后能不能安全重试」。
    //
    // RequestSpec.method 只允许 POST / PATCH / DELETE（GET 是默认值）。
    //   - DELETE 天然幂等（重复删除结果相同）
    //   - POST / PATCH 不是 —— 除非调用方显式声明 idempotent: true
    //     （意味着它带了 idempotencyKey，服务端会去重）
    const method = spec.method ?? 'GET';
    const retryable = method !== 'POST' && method !== 'PATCH' ? true : spec.idempotent === true;

    let lastError: unknown;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      try {
        const outcome = await this.sendOnce<T>(spec, url, timeoutMs, attempt);

        if (outcome.ok) return outcome.value;

        /**
         * 可重试且还有额度。
         *
         * ⚠️ **必须同时满足幂等条件**，否则会重复创建资源：
         *    POST /v1/runs（发起 Agent 运行）如果因为 500 被重试，
         *    会创建两次运行、扣两次费 —— 即使有 idempotencyKey 也依赖调用方传入。
         *
         * 判定规则：
         *   - GET / PUT / DELETE / HEAD / OPTIONS：天然幂等，可重试
         *   - POST / PATCH：只有显式声明 idempotent: true 才重试
         *     （调用方传了 idempotencyKey 时才应该这么声明）
         */
        if (isRetryableStatus(outcome.error.status) && attempt <= maxRetries && retryable) {
          lastError = outcome.error;
          await sleep(outcome.retryAfterMs ?? backoffDelay(attempt), spec.signal);
          continue;
        }

        throw outcome.error;
      } catch (error) {
        // 返回 'retry' 表示已退避完可以重试；否则该函数自己抛出终态错误
        await this.handleTransportError(error, {
          spec,
          retryable,
          attempt,
          maxRetries,
          timeoutMs,
        });
      }
    }

    throw lastError instanceof Error ? lastError : new OrbitNetworkError('请求失败');
  }

  private async parseError(response: Response): Promise<OrbitApiError> {
    const text = await response.text().catch(() => '');

    // 后端统一结构：{ error: { code, message, details, requestId } }
    try {
      const parsed = JSON.parse(text) as {
        error?: { code?: string; message?: string; details?: unknown; requestId?: string };
      };
      const body = parsed.error;
      if (body?.code) {
        return new OrbitApiError({
          code: body.code,
          message: body.message ?? `请求失败（HTTP ${response.status}）`,
          status: response.status,
          details: body.details,
          requestId: body.requestId ?? response.headers.get('x-request-id'),
        });
      }
    } catch {
      // 非 JSON 响应（网关错误页等）：落到下面的兜底
    }

    return new OrbitApiError({
      code: statusToCode(response.status),
      message: text.slice(0, 200) || `请求失败（HTTP ${response.status}）`,
      status: response.status,
      requestId: response.headers.get('x-request-id'),
    });
  }

  /**
   * SSE 流式请求。
   *
   * 返回原始 Response：解析交给上层（不同 API 的事件类型不同）。
   * 这里只负责建立连接与错误归一化 —— 流式请求**不重试**：
   * 一旦开始吐数据重连会产生重复内容。
   */
  async streamRequest(spec: RequestSpec): Promise<Response> {
    const url = this.buildUrl(spec.path, spec.query);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: spec.method,
        headers: this.buildHeaders({
          'content-type': 'application/json',
          accept: 'text/event-stream',
        }),
        ...(spec.body !== undefined ? { body: JSON.stringify(spec.body) } : {}),
        ...(spec.signal ? { signal: spec.signal } : {}),
      });
    } catch (error) {
      throw new OrbitNetworkError(
        `流式请求失败：${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }

    if (!response.ok) {
      throw await this.parseError(response);
    }
    if (!response.body) {
      throw new OrbitNetworkError('响应没有 body，无法读取流');
    }

    return response;
  }
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;

  // 秒数形式
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

  // HTTP 日期形式
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());

  return null;
}

function statusToCode(status: number): string {
  switch (status) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 422:
      return 'VALIDATION_FAILED';
    case 429:
      return 'RATE_LIMITED';
    case 503:
      return 'SERVICE_UNAVAILABLE';
    default:
      return status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR';
  }
}
