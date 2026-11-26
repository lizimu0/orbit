import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify, errors as joseErrors, type JWTPayload } from 'jose';
import { env } from './env.js';
import { UnauthorizedError } from './errors.js';
import { MEMBERSHIP_ROLES, type MembershipRoleName } from './roles.js';

/**
 * JWT 签发与校验（jose）。
 *
 * 两种令牌：
 * - access token：短 TTL，随请求头 `Authorization: Bearer` 或 httpOnly cookie 传输，
 *   payload 含 `sub`(userId) / `tid`(tenantId) / `role` / `sid`(sessionId)。
 * - refresh token：长 TTL，但**每次刷新都轮换**，且只在 DB 里存哈希（sessions.token_hash）。
 *   它本身也签名，这样伪造/篡改的 token 在查库前就被拒掉，减少无效 DB 查询。
 *
 * 注意：access token 里的 role 只是快照，最终权限以 DB 的 membership 为准
 * （见 middleware/tenant.ts），避免降权后旧 token 仍有高权限。
 */

const ISSUER = 'orbit';
const AUDIENCE = 'orbit-api';
const ACCESS_TYPE = 'access';
const REFRESH_TYPE = 'refresh';

const accessSecret = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
const refreshSecret = new TextEncoder().encode(env.JWT_REFRESH_SECRET);

export interface AccessTokenClaims {
  userId: string;
  tenantId?: string;
  role?: MembershipRoleName;
  /** 签发该 token 的会话 id（= Session.id），logout 时据此精确撤销 */
  sessionId?: string;
}

export interface RefreshTokenClaims {
  userId: string;
  /** 令牌家族：同一登录链路共享，重放时整族撤销 */
  familyId: string;
  tenantId?: string;
}

function isRole(value: unknown): value is MembershipRoleName {
  return typeof value === 'string' && (MEMBERSHIP_ROLES as readonly string[]).includes(value);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** 签发 access token。返回 token 与过期秒数（方便 set-cookie 的 maxAge） */
export async function signAccessToken(
  claims: AccessTokenClaims,
  ttlSeconds: number = env.JWT_ACCESS_TTL_SECONDS,
): Promise<{ token: string; expiresIn: number }> {
  const payload: JWTPayload = { typ: ACCESS_TYPE };
  if (claims.tenantId !== undefined) payload.tid = claims.tenantId;
  if (claims.role !== undefined) payload.role = claims.role;
  if (claims.sessionId !== undefined) payload.sid = claims.sessionId;

  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(nowSeconds())
    .setExpirationTime(nowSeconds() + ttlSeconds)
    .sign(accessSecret);

  return { token, expiresIn: ttlSeconds };
}

/**
 * 签发 refresh token。
 *
 * payload 只带 `fam`（家族）与可选 `tid`：轮换时靠 DB 里的 `token_hash` 唯一定位旧会话行，
 * 不把 sessionId 写进 token——否则「签 token 需要 sessionId、建 session 需要 tokenHash」
 * 会形成循环依赖，得自己生成主键才能解开。
 */
export async function signRefreshToken(
  claims: RefreshTokenClaims,
  ttlSeconds: number = env.JWT_REFRESH_TTL_SECONDS,
): Promise<{ token: string; expiresIn: number; expiresAt: Date }> {
  const payload: JWTPayload = {
    typ: REFRESH_TYPE,
    fam: claims.familyId,
  };
  if (claims.tenantId !== undefined) payload.tid = claims.tenantId;

  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt(nowSeconds())
    .setExpirationTime(nowSeconds() + ttlSeconds)
    .sign(refreshSecret);

  return {
    token,
    expiresIn: ttlSeconds,
    expiresAt: new Date(Date.now() + ttlSeconds * 1000),
  };
}

/**
 * 校验 access token。
 * 任何失败（过期、签名不对、类型不符）都统一抛 UnauthorizedError，
 * 不区分原因，避免给攻击者提供枚举信息。
 */
export async function verifyAccessToken(token: string): Promise<AccessTokenClaims> {
  let payload: JWTPayload;
  try {
    const result = await jwtVerify(token, accessSecret, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
    });
    payload = result.payload;
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) {
      throw new UnauthorizedError('访问令牌已过期', { reason: 'token_expired' });
    }
    throw new UnauthorizedError('访问令牌无效', { reason: 'token_invalid' });
  }

  if (payload.typ !== ACCESS_TYPE) {
    throw new UnauthorizedError('令牌类型不匹配', { reason: 'token_type_mismatch' });
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new UnauthorizedError('访问令牌缺少主体', { reason: 'token_missing_subject' });
  }

  const claims: AccessTokenClaims = { userId: payload.sub };
  if (typeof payload.tid === 'string') claims.tenantId = payload.tid;
  if (isRole(payload.role)) claims.role = payload.role;
  if (typeof payload.sid === 'string') claims.sessionId = payload.sid;
  return claims;
}

/** 校验 refresh token 的签名与结构（不做轮换/重放判断，那部分在 service 里配合 DB 完成） */
export async function verifyRefreshToken(token: string): Promise<RefreshTokenClaims> {
  let payload: JWTPayload;
  try {
    const result = await jwtVerify(token, refreshSecret, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
    });
    payload = result.payload;
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) {
      throw new UnauthorizedError('刷新令牌已过期，请重新登录', { reason: 'refresh_expired' });
    }
    throw new UnauthorizedError('刷新令牌无效', { reason: 'refresh_invalid' });
  }

  if (payload.typ !== REFRESH_TYPE) {
    throw new UnauthorizedError('令牌类型不匹配', { reason: 'token_type_mismatch' });
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new UnauthorizedError('刷新令牌缺少主体', { reason: 'refresh_missing_subject' });
  }
  if (typeof payload.fam !== 'string' || payload.fam.length === 0) {
    throw new UnauthorizedError('刷新令牌缺少家族标识', { reason: 'refresh_missing_family' });
  }

  const claims: RefreshTokenClaims = {
    userId: payload.sub,
    familyId: payload.fam,
  };
  if (typeof payload.tid === 'string') claims.tenantId = payload.tid;
  return claims;
}

/** 解析 `Authorization: Bearer xxx`，非法格式返回 null */
export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1];
  return token && token.length > 0 ? token.trim() : null;
}
