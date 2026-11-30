import { randomUUID } from 'node:crypto';
import { type JWTPayload, errors as joseErrors, jwtVerify, SignJWT } from 'jose';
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

const EMAIL_AUDIENCE = 'orbit-email';

export type EmailTokenPurpose = 'verify-email' | 'reset-password';

/** 邮箱验证 / 重置密码。无状态，不落库；过期或用途不对就拒绝。 */
export async function signPurposeToken(params: {
  userId: string;
  email: string;
  purpose: EmailTokenPurpose;
  ttl: string;
}): Promise<string> {
  /**
   * ⚠️ **额外带一个毫秒级时间戳 `ts`（第六次复审 P1）。**
   *
   *   JWT 的 `iat` 按 RFC 7519 只到**秒**（NumericDate），
   *   而"改密前 0.3 秒签发"与"改密后 0.6 秒签发"在原判据下
   *   `floor(iat)` 相同 → 无法区分，旧链接会漏过。
   *
   *   填到秒是规范限制，改不了；所以自己在 payload 里放一个毫秒时间戳。
   *   它由本服务签发并参与签名，与 `iat` 一样不可伪造。
   *
   *   校验侧优先用它；只有旧 token（本字段不存在）才退回 `iat`，
   *   而那时只能按秒比较 —— 这是**兼容性妥协**，不是正确性妥协：
   *   旧 token 的有效期很短（1 小时），过期后自动消失。
   */
  const issuedAtMs = Date.now();
  return new SignJWT({
    purpose: params.purpose,
    email: params.email,
    ts: issuedAtMs,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(params.userId)
    .setIssuer(ISSUER)
    .setAudience(EMAIL_AUDIENCE)
    .setIssuedAt(Math.floor(issuedAtMs / 1000))
    .setExpirationTime(params.ttl)
    .sign(accessSecret);
}

export async function verifyPurposeToken(
  token: string,
  purpose: EmailTokenPurpose,
): Promise<{ userId: string; email: string; issuedAt: Date; issuedAtMs: number }> {
  let payload: JWTPayload;
  try {
    const result = await jwtVerify(token, accessSecret, {
      issuer: ISSUER,
      audience: EMAIL_AUDIENCE,
      algorithms: ['HS256'],
    });
    payload = result.payload;
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) {
      throw new UnauthorizedError('链接已过期，请重新发送', { reason: 'purpose_expired' });
    }
    throw new UnauthorizedError('链接无效', { reason: 'purpose_invalid' });
  }
  if (payload.purpose !== purpose) {
    throw new UnauthorizedError('链接用途不匹配', { reason: 'purpose_mismatch' });
  }
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') {
    throw new UnauthorizedError('链接缺少主体', { reason: 'purpose_missing_subject' });
  }
  if (typeof payload.iat !== 'number') {
    /**
     * ⚠️ 缺少 iat 就无法判断"这个链接是否在改密前签发"。
     *
     *   拒绝而不是放行：放行等于绕过一次性约束 —— 一个能拿到旧链接的攻击者
     *   只要 token 里没有 iat，就在受害者改密后仍然有效。
     *   签发侧（signPurposeToken）总是 `.setIssuedAt()`，正常情况下不会走到这里。
     */
    throw new UnauthorizedError('链接无效', { reason: 'purpose_missing_iat' });
  }

  /**
   * 毫秒级签发时刻：优先用自定义 `ts` 声明，缺失时退回秒级 `iat`。
   *
   * ⚠️ 为什么必须区分这两种情况（第六次复审 P1）：
   *   只有秒级精度时，"改密前 0.3s 签发"与"改密后 0.6s 签发"的
   *   `floor(iat)` 完全相同 → 无法判断先后 → 旧链接会漏过。
   *   新签发的 token 都带 `ts`，能精确到毫秒；
   *   只有升级前签发的旧 token 才退回秒级比较（它们最多 1 小时后自然过期）。
   */
  const issuedAtMs =
    typeof payload.ts === 'number' && Number.isFinite(payload.ts) ? payload.ts : payload.iat * 1000;

  return {
    userId: payload.sub,
    email: payload.email,
    issuedAt: new Date(payload.iat * 1000),
    issuedAtMs,
  };
}

/** 解析 `Authorization: Bearer xxx`，非法格式返回 null */
export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1];
  return token && token.length > 0 ? token.trim() : null;
}
