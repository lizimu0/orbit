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

export function setAccessToken(token: string | null): void {
  accessToken = token;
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

async function refreshSession(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;

  const pending = (async () => {
    try {
      const response = await fetch(`${API_BASE_URL}${API_PREFIX}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { accept: 'application/json' },
      });
      return response.ok;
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

  // 401：先刷新一次再重放；刷新失败则抛 UNAUTHORIZED，由页面引导重新登录
  if (response.status === 401 && allowRefresh && !path.startsWith('/auth/refresh')) {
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
