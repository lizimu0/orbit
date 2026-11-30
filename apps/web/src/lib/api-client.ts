/**
 * 统一 fetch 封装。
 *
 * 约定（与后端一致）：
 * - 基地址 NEXT_PUBLIC_API_URL（默认 http://localhost:4000），业务接口前缀 /v1
 * - 鉴权走 httpOnly cookie（orbit_at / orbit_rt），fetch 始终 credentials: 'include'
 * - 错误体：{ error: { code, message, details?, requestId? } }
 * - 401 时尝试 /v1/auth/refresh 一次，成功后重放原请求
 */

import { API_BASE_URL } from './env';

const API_PREFIX = '/v1';

/**
 * 认证端点：这些路径返回的 401 表示"凭据不正确"，**不是"会话过期"**。
 *
 * 它们不能走 refresh 重放逻辑（见 execute 里 401 分支的说明）。
 */
const AUTH_ENDPOINTS = [
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/logout',
  '/auth/me',
  '/auth/verify-email',
  '/auth/forgot-password',
  '/auth/reset-password',
] as const;

/** 网络层错误码：后端未启动 / DNS 失败 / 跨域被拦 / 请求被中断 */
export const NETWORK_ERROR_CODE = 'NETWORK_ERROR';
export const UNAUTHORIZED_CODE = 'UNAUTHORIZED';

export interface ApiErrorPayload {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

export class ApiError extends Error {
  /** HTTP 状态码；0 表示请求没到达后端 */
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly requestId: string | null;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    requestId?: string | null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId ?? null;
  }

  /** 后端不可达（区别于业务错误，UI 上提示「检查 API 是否启动」） */
  get isNetworkError(): boolean {
    return this.code === NETWORK_ERROR_CODE;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

/** 把任意异常转成可展示的中文文案 */
export function toErrorMessage(error: unknown, fallback = '请求失败，请稍后重试'): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  method?: HttpMethod;
  body?: unknown;
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// 显式 Authorization 头：cookie 是主要凭据，accessToken 仅在内存中留存备查
// ---------------------------------------------------------------------------

let accessToken: string | null = null;
/** access token 的过期时间戳（毫秒）；未知时为 null */
let accessTokenExpiresAt: number | null = null;

export function setAccessToken(token: string | null): void {
  accessToken = token;
  accessTokenExpiresAt = token ? readJwtExpiry(token) : null;
}

/**
 * 读取 token 的过期时间（毫秒时间戳）。
 *
 * 为什么要主动知道过期时间：
 *   只靠 401 被动刷新有个体验问题 —— 用户点开页面、数据加载到一半，
 *   token 恰好过期，请求先失败再刷新再重放，界面会闪一下。
 *   更糟的是并发请求会各自触发一次 401（虽有 refreshPromise 去重，但仍有延迟）。
 *
 *   主动续期能在 token 快到期时先刷新，请求本身就不会失败。
 *
 * JWT 解析不做验签（前端无法验，也不需要）——
 * 只读 exp 用于调度，安全性由后端保证。
 */
function readJwtExpiry(token: string): number | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    // base64url → base64
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
    const json = JSON.parse(atob(padded)) as { exp?: number };
    return typeof json.exp === 'number' ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** 距离过期还有多久（毫秒）；未知时返回 null */
function msUntilExpiry(): number | null {
  if (!accessTokenExpiresAt) return null;
  return accessTokenExpiresAt - Date.now();
}

export function getAccessToken(): string | null {
  return accessToken;
}

let tenantScope: { tenantId: string | null } | null = null;

/** 控制台为当前文档固定请求的工作区，切换工作区时重新加载文档。 */
export function bindTenantScope(tenantId: string | null): () => void {
  const scope = { tenantId };
  tenantScope = scope;
  return () => {
    if (tenantScope === scope) tenantScope = null;
  };
}

export function tenantHeaders(): Record<string, string> {
  return tenantScope?.tenantId ? { 'x-tenant-id': tenantScope.tenantId } : {};
}

// ---------------------------------------------------------------------------
// 内部实现
// ---------------------------------------------------------------------------

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const url = new URL(`${API_BASE_URL}${API_PREFIX}${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === null || value === undefined || value === '') continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function isErrorPayload(value: unknown): value is ApiErrorPayload {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = (value as { error?: unknown }).error;
  if (typeof candidate !== 'object' || candidate === null) return false;
  const detail = candidate as { code?: unknown; message?: unknown };
  return typeof detail.code === 'string' && typeof detail.message === 'string';
}

async function parseErrorResponse(response: Response): Promise<ApiError> {
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (isErrorPayload(payload)) {
    const { code, message, details, requestId } = payload.error;
    return new ApiError(response.status, code, message, details, requestId);
  }

  return new ApiError(
    response.status,
    `HTTP_${response.status}`,
    response.statusText
      ? `请求失败（${response.statusText}）`
      : `请求失败（HTTP ${response.status}）`,
  );
}

/** 并发请求共享同一次刷新，避免刷新风暴 */
let refreshPromise: Promise<boolean> | null = null;

/**
 * 用 refresh cookie 换新的 access token。
 *
 * 导出供**服务端渲染失败后的客户端补救**使用：
 * layout 的 getMe() 拿到 401 时，客户端组件会调它续期。
 */
export async function refreshSession(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;

  const pending = (async () => {
    try {
      const response = await fetch(`${API_BASE_URL}${API_PREFIX}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          accept: 'application/json',
          // ⚠️ 必须带 content-type + 空 JSON body。
          //
          // 后端 /auth/refresh 声明了 `body: refreshInputSchema`（refreshToken 可选，
          // 通常从 httpOnly cookie 读）。Fastify 在没有 content-type 时会返回
          // 415 UNSUPPORTED_MEDIA_TYPE；声明了 content-type 却不给 body 则返回 400。
          //
          // 早期这里两者都没有 → **刷新永远失败** → 用户 15 分钟后被踢回登录页。
          'content-type': 'application/json',
        },
        body: '{}',
      });

      if (!response.ok) return false;

      // ⚠️ **必须保存新 token**。
      //
      // 早期实现只返回 response.ok，不更新 accessToken ——
      // 后果是：刷新"成功"了，但下一个请求用的还是旧 token，
      // 于是又 401，再刷新，再 401…… 表现为「登录后无法自动续期」，
      // 用户 15 分钟后被踢回登录页。
      //
      // 这个 bug 在服务端主动续期（提前刷新）时也会暴露：
      // 刷新后 token 没变，等于没刷。
      const payload = (await response.json().catch(() => null)) as {
        accessToken?: string;
        access_token?: string;
      } | null;

      const nextToken = payload?.accessToken ?? payload?.access_token ?? null;
      if (nextToken) {
        setAccessToken(nextToken);
      }

      return true;
    } catch {
      return false;
    }
  })();

  refreshPromise = pending;
  try {
    return await pending;
  } finally {
    if (refreshPromise === pending) refreshPromise = null;
  }
}

async function execute<T>(
  path: string,
  options: RequestOptions,
  allowRefresh: boolean,
): Promise<T> {
  const { method = 'GET', body, query, signal, headers } = options;
  const hasBody = body !== undefined;

  /**
   * 默认超时。
   *
   * ⚠️ 这是浏览器 E2E 抓到的真实问题：
   *   此前调用方不传 signal 时，fetch **没有任何超时**。
   *   后端挂起（不是拒绝连接，而是 TCP 连上但不响应）时，
   *   请求会挂到浏览器自身的超时（可达数分钟），页面表现为「永久加载」。
   *
   *   浏览器 E2E 里具体表现为：接受邀请页在无后端时 20 秒仍未完成 goto。
   *
   *   15 秒是权衡：足够覆盖慢查询（文档列表、用量聚合），
   *   又不会让用户对着转圈等到放弃。
   *   调用方传了 signal 时以调用方为准（可组合，取更早触发的那个）。
   */
  const DEFAULT_TIMEOUT_MS = 15_000;
  const timeoutSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  // ── 主动续期 ──
  //
  // 在发请求**之前**检查 token 是否即将过期。
  // 提前量 60 秒：足够覆盖一次往返 + 时钟偏差，又不会频繁刷新。
  //
  // 为什么不等 401：等 401 意味着这次请求已经失败了，
  // 用户会看到一次闪断（或至少多一个 RTT），并发请求还会各自撞 401。
  //
  // 失败不影响本次请求 —— 后续若真的 401，下面的被动刷新仍会兜住。
  if (allowRefresh && accessToken && !path.startsWith('/auth/refresh')) {
    const remaining = msUntilExpiry();
    if (remaining !== null && remaining < 60_000) {
      await refreshSession();
    }
  }

  let response: Response;
  try {
    response = await fetch(buildUrl(path, query), {
      method,
      credentials: 'include',
      signal: combinedSignal,
      headers: {
        accept: 'application/json',
        ...(hasBody ? { 'content-type': 'application/json' } : {}),
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        ...headers,
      },
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    throw new ApiError(
      0,
      NETWORK_ERROR_CODE,
      `无法连接后端服务（${API_BASE_URL}），请确认 API 已启动`,
      error,
    );
  }

  /**
   * 401：先刷新一次再重放；刷新失败则抛 UNAUTHORIZED，由页面引导重新登录。
   *
   * ⚠️ **必须豁免所有认证端点，不只是 /auth/refresh（P1-11）。**
   *
   *   早期只豁免 `/auth/refresh`。后果：
   *     1. 登录输错密码 → 后端返回 401（`INVALID_CREDENTIALS`）
   *        → 这里误判为"access token 过期" → 调 `refreshSession()`
   *        → 若浏览器还残留旧账号的 refresh cookie，**会静默续期上一个账号**
   *          并重放登录请求，最终把"邮箱或密码不正确"覆盖成"登录状态已失效"
   *     2. 注册时邮箱已存在返回 401/409 同样被误处理
   *
   *   这些端点的 401 语义是"凭据不对"，与"会话过期"是两回事，
   *   不能走续期逻辑。
   */
  if (
    response.status === 401 &&
    allowRefresh &&
    !AUTH_ENDPOINTS.some((authPath) => path.startsWith(authPath))
  ) {
    const refreshed = await refreshSession();
    if (refreshed) return execute<T>(path, options, false);
    throw new ApiError(401, UNAUTHORIZED_CODE, '登录状态已失效，请重新登录');
  }

  if (!response.ok) throw await parseErrorResponse(response);

  if (response.status === 204) return undefined as unknown as T;

  const text = await response.text();
  if (!text) return undefined as unknown as T;

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(response.status, 'INVALID_JSON', '后端返回了无法解析的响应');
  }
}

export function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const route = path.split('?')[0];
  const accountRoute =
    route === '/tenants' || path.startsWith('/auth/') || path.startsWith('/invitations/');
  const headers = { ...(accountRoute ? {} : tenantHeaders()), ...options.headers };
  return execute<T>(path, { ...options, headers }, true);
}

type RequestInitWithoutBody = Omit<RequestOptions, 'method' | 'body'>;

export const apiClient = {
  get: <T>(path: string, options?: RequestInitWithoutBody): Promise<T> =>
    request<T>(path, { ...options, method: 'GET' }),
  post: <T>(path: string, body?: unknown, options?: RequestInitWithoutBody): Promise<T> =>
    request<T>(path, { ...options, method: 'POST', body }),
  patch: <T>(path: string, body?: unknown, options?: RequestInitWithoutBody): Promise<T> =>
    request<T>(path, { ...options, method: 'PATCH', body }),
  delete: <T>(path: string, options?: RequestInitWithoutBody): Promise<T> =>
    request<T>(path, { ...options, method: 'DELETE' }),
};
