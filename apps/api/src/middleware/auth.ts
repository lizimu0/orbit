import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { setContextIdentity } from '../lib/context.js';
import { readAccessToken } from '../lib/cookies.js';
import { UnauthorizedError } from '../lib/errors.js';
import { verifyAccessToken } from '../lib/jwt.js';

/**
 * 认证中间件。
 *
 * 令牌来源优先级：`Authorization: Bearer` > httpOnly cookie。
 * 这样浏览器走 cookie、CLI/第三方走 header，两条路互不干扰。
 *
 * 只负责「你是谁」（认证）；「你能在哪个租户干什么」交给 tenant 中间件（授权）。
 */

export const authenticate: preHandlerHookHandler = async (request: FastifyRequest) => {
  const token = readAccessToken(request);
  if (!token) {
    throw new UnauthorizedError('缺少访问令牌', { reason: 'missing_token' });
  }

  const claims = await verifyAccessToken(token);

  request.auth = {
    userId: claims.userId,
    ...(claims.tenantId !== undefined ? { tenantId: claims.tenantId } : {}),
    ...(claims.role !== undefined ? { role: claims.role } : {}),
    ...(claims.sessionId !== undefined ? { sessionId: claims.sessionId } : {}),
  };

  // 让同一请求内的业务日志自动带上 userId / tenantId
  setContextIdentity({
    userId: claims.userId,
    ...(claims.tenantId !== undefined ? { tenantId: claims.tenantId } : {}),
    ...(claims.role !== undefined ? { role: claims.role } : {}),
  });
};

/**
 * 可选认证：有令牌就解析，没有也放行。
 * 用于「公开但登录后能多看到点东西」的接口（如公开分享页）。
 */
export const optionalAuth: preHandlerHookHandler = async (request: FastifyRequest) => {
  const token = readAccessToken(request);
  if (!token) return;

  try {
    const claims = await verifyAccessToken(token);
    request.auth = {
      userId: claims.userId,
      ...(claims.tenantId !== undefined ? { tenantId: claims.tenantId } : {}),
      ...(claims.role !== undefined ? { role: claims.role } : {}),
      ...(claims.sessionId !== undefined ? { sessionId: claims.sessionId } : {}),
    };
    setContextIdentity({
      userId: claims.userId,
      ...(claims.tenantId !== undefined ? { tenantId: claims.tenantId } : {}),
    });
  } catch {
    // 令牌无效按匿名处理：这是可选认证，不打断请求
  }
};

/** handler 里取当前用户 id（前置条件：已挂 authenticate） */
export function requireUserId(request: FastifyRequest): string {
  const userId = request.auth?.userId;
  if (!userId) {
    throw new UnauthorizedError('未认证');
  }
  return userId;
}
