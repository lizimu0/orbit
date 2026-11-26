import { API_PREFIX, COOKIE_NAMES } from '@orbit/config';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env, isProduction } from './env.js';

/**
 * 认证 cookie。
 *
 * 设计：
 * - access token 放 httpOnly cookie（`orbit_at`），路径 `/`，浏览器自动携带；
 * - refresh token 放 httpOnly cookie（`orbit_rt`），**路径限定在 `/v1/auth`**，
 *   这样它不会被其它接口无意带出去，缩小 XSS/CSRF 的暴露面；
 * - 当前租户 id 放可读 cookie（`orbit_tid`），它不是秘密，前端切租户要用。
 *
 * 同时仍然支持 `Authorization: Bearer`（CLI / 第三方集成走这条），
 * 两条路互不干扰：header 优先，见 middleware/auth.ts。
 */

const isSecure = isProduction;

const baseCookieOptions = {
  httpOnly: true,
  secure: isSecure,
  sameSite: 'lax' as const,
  domain: env.COOKIE_DOMAIN === 'localhost' ? undefined : env.COOKIE_DOMAIN,
  path: '/',
};

const refreshCookieOptions = {
  ...baseCookieOptions,
  path: `${API_PREFIX}/auth`,
};

export function setAuthCookies(
  reply: FastifyReply,
  tokens: {
    accessToken: string;
    refreshToken: string;
    accessExpiresIn: number;
    refreshExpiresIn: number;
  },
): void {
  reply.setCookie(COOKIE_NAMES.ACCESS, tokens.accessToken, {
    ...baseCookieOptions,
    maxAge: tokens.accessExpiresIn,
  });
  reply.setCookie(COOKIE_NAMES.REFRESH, tokens.refreshToken, {
    ...refreshCookieOptions,
    maxAge: tokens.refreshExpiresIn,
  });
}

export function clearAuthCookies(reply: FastifyReply): void {
  // 清除时 path / domain 必须与写入时一致，否则浏览器会留下同名残留 cookie
  reply.clearCookie(COOKIE_NAMES.ACCESS, { path: baseCookieOptions.path });
  reply.clearCookie(COOKIE_NAMES.REFRESH, { path: refreshCookieOptions.path });
}

/** 当前租户 cookie：前端可读，用于 UI 记住「上次在哪个租户」 */
export function setTenantCookie(reply: FastifyReply, tenantId: string): void {
  reply.setCookie(COOKIE_NAMES.TENANT, tenantId, {
    httpOnly: false,
    secure: isSecure,
    sameSite: 'lax' as const,
    domain: baseCookieOptions.domain,
    path: '/',
    maxAge: env.JWT_REFRESH_TTL_SECONDS,
  });
}

export function clearTenantCookie(reply: FastifyReply): void {
  reply.clearCookie(COOKIE_NAMES.TENANT, { path: '/' });
}

/** 读 access token：header 优先，其次 cookie */
export function readAccessToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const token = match?.[1]?.trim();
    if (token) return token;
  }
  return request.cookies[COOKIE_NAMES.ACCESS] ?? null;
}

/** 读 refresh token：body 优先（非浏览器客户端），其次 cookie */
export function readRefreshToken(request: FastifyRequest, fromBody?: string): string | null {
  if (fromBody && fromBody.length > 0) return fromBody;
  return request.cookies[COOKIE_NAMES.REFRESH] ?? null;
}
