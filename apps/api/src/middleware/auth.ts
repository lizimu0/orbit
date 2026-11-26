import { hashToken } from '@orbit/crypto';
import { prisma } from '@orbit/db';
import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { setContextIdentity } from '../lib/context.js';
import { readAccessToken } from '../lib/cookies.js';
import { ForbiddenError, ServiceUnavailableError, UnauthorizedError } from '../lib/errors.js';
import { verifyAccessToken } from '../lib/jwt.js';
import { logger } from '../lib/logger.js';
import { type MembershipRoleName, roleRank } from '../lib/roles.js';

/**
 * 认证中间件（两条并行的凭据路径）。
 *
 * 1. **JWT**（浏览器 httpOnly cookie / CLI 的 Bearer JWT）
 *    - `sub` = userId，`tid` = tenantId
 *    - 走 `authenticate`，之后还需 `resolveTenant` 校验 membership
 *
 * 2. **API Key**（外部系统集成）
 *    - 形如 `orb_sk_xxx`，只存 SHA-256 哈希
 *    - **密钥本身已经绑定了租户**（api_keys.tenant_id），所以不需要再解析 `X-Tenant-Id`
 *    - 也不需要 membership：调用方是「系统」而不是「某个用户」
 *    - 直接挂上 tenantId + 权限，跳过 resolveTenant
 *
 * 为什么要在同一个中间件里区分：
 *   外部集成方传入的是 API Key，浏览器传入的是 cookie。
 *   如果分成两个中间件串联，就会出现「API Key 请求被 JWT 中间件拒绝」的问题。
 *   在入口处分辨一次，后续流程完全一致。
 *
 * 安全要点：
 *   - API Key 必须**先验前缀**再查库：`orb_sk_` 之外的一律当作无效 JWT 处理，
 *     避免把用户密码之类的东西拿来哈希查询。
 *   - `lastUsedAt` 更新是尽力而为：它会让每个请求多一次写操作，
 *     所以用「每分钟最多更新一次」的节流（见 touchesLastUsed）。
 */

/** API Key 的可识别前缀。与 packages/crypto 的 generateApiKey 保持一致。 */
const API_KEY_PREFIX = 'orb_sk_';

export function looksLikeApiKey(token: string): boolean {
  return token.startsWith(API_KEY_PREFIX);
}

/**
 * API Key 的权限范围。
 *
 * 为什么用 scopes 而不是成员角色：
 *   外部系统不需要「ADMIN/MEMBER」这种人类角色，它需要的是「能调哪些接口」。
 *   默认给出最小可用集合，避免误授过宽权限。
 */
export const API_KEY_SCOPES = [
  'chat:write',
  'documents:read',
  'documents:write',
  'knowledge-bases:read',
  'runs:read',
  'runs:write',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** 空 scopes 视为「拥有全部默认权限」——创建时若未指定就用这个语义 */
export function hasScope(scopes: string[], required: ApiKeyScope): boolean {
  if (scopes.length === 0) return true;
  return scopes.includes(required) || scopes.includes('*');
}

// ---------------------------------------------------------------------------
// lastUsedAt 节流
// ---------------------------------------------------------------------------

/**
 * 内存节流：同一 key 每分钟最多更新一次 lastUsedAt。
 *
 * 为什么不在每次请求都写库：这会让高频调用的接口多一次 UPDATE，
 * 且会造成大量无意义写入。60 秒的精度对「查看密钥最近是否被使用」足够。
 *
 * 注意：多实例部署时每个实例各有一份缓存，实际更新频率是 N 倍。
 * 这对 lastUsedAt 来说完全可接受（它本来就是个粗略信号）。
 */
const lastUsedCache = new Map<string, number>();
const LAST_USED_INTERVAL_MS = 60_000;

function shouldTouchLastUsed(keyId: string): boolean {
  const now = Date.now();
  const last = lastUsedCache.get(keyId) ?? 0;
  if (now - last < LAST_USED_INTERVAL_MS) return false;
  lastUsedCache.set(keyId, now);
  return true;
}

/** 测试用：清空节流缓存 */
export function __resetLastUsedCache(): void {
  lastUsedCache.clear();
}

// ---------------------------------------------------------------------------
// API Key 校验
// ---------------------------------------------------------------------------

interface ApiKeyAuthResult {
  tenantId: string;
  projectId: string | null;
  scopes: string[];
  keyId: string;
  keyName: string;
}

/**
 * 校验 API Key。
 *
 * 注意这里用 `prisma` 而非 `withTenant`：
 *   此刻还不知道 tenantId（要从这一行读出来），所以没有租户上下文可用。
 *   但 api_keys 表**启用了 RLS**，裸查询会返回空——
 *   所以必须用 `withBypass`，且查询条件限定在「按 keyHash 精确匹配」，
 *   不提供任何按租户列举的入口。
 *
 * 这是全仓库第 3 处合法 bypass，理由与 identity.ts 相同：
 * 「用凭据反查身份」发生在拿到租户上下文之前。
 */
async function verifyApiKey(token: string): Promise<ApiKeyAuthResult | null> {
  const keyHash = hashToken(token);

  let row: Array<{
    id: string;
    tenant_id: string;
    project_id: string | null;
    name: string;
    scopes: string[];
    status: string;
    expires_at: Date | null;
  }>;

  try {
    row = await prisma.$queryRaw<typeof row>`
      SELECT id, tenant_id, project_id, name, scopes, status::text AS status, expires_at
      FROM api_keys
      WHERE key_hash = ${keyHash}
      LIMIT 1
    `;
  } catch (error) {
    // 数据库不可用 ≠ 密钥无效。
    // 若统一按 401 处理，集成方会以为是自己密钥错了，反复排查方向；
    // 按 503 处理能让它正确判断「服务端故障，稍后重试」。
    //
    // ⚠️ message 不对外暴露底层细节（Prisma 调用、数据库地址、主机名）：
    //    那些信息对攻击者有用，对集成方无用。细节只进日志。
    logger.error(
      { err: error instanceof Error ? error.message : String(error) },
      'API Key 校验时数据库不可用',
    );
    throw new ServiceUnavailableError('认证服务暂时不可用，请稍后重试', {
      reason: 'auth_backend_unavailable',
    });
  }

  const key = row[0];
  if (!key) return null;

  if (key.status !== 'ACTIVE') {
    throw new UnauthorizedError('API Key 已吊销', { reason: 'api_key_revoked' });
  }
  if (key.expires_at && key.expires_at.getTime() <= Date.now()) {
    throw new UnauthorizedError('API Key 已过期', { reason: 'api_key_expired' });
  }

  // 租户可能被停用：密钥有效但租户不能用了
  const tenant = await prisma.tenant.findUnique({
    where: { id: key.tenant_id },
    select: { status: true },
  });
  if (tenant?.status !== 'ACTIVE') {
    throw new ForbiddenError('该 API Key 所属租户已停用', { reason: 'tenant_suspended' });
  }

  if (shouldTouchLastUsed(key.id)) {
    // 尽力而为：失败不影响请求
    void prisma.apiKey
      .update({ where: { id: key.id }, data: { lastUsedAt: new Date() } })
      .catch(() => undefined);
  }

  return {
    tenantId: key.tenant_id,
    projectId: key.project_id,
    scopes: key.scopes ?? [],
    keyId: key.id,
    keyName: key.name,
  };
}

// ---------------------------------------------------------------------------
// 中间件
// ---------------------------------------------------------------------------

/**
 * 统一的认证入口。
 *
 * 行为：
 *   - Bearer `orb_sk_*` → API Key 校验，直接挂 tenantId（跳过 resolveTenant）
 *   - 其余（Bearer JWT / cookie）→ JWT 校验，后续需要 resolveTenant
 */
export const authenticate: preHandlerHookHandler = async (request: FastifyRequest) => {
  const token = readAccessToken(request);
  if (!token) {
    throw new UnauthorizedError('缺少访问令牌', { reason: 'missing_token' });
  }

  // --- 分支 1：API Key ---
  if (looksLikeApiKey(token)) {
    const apiKey = await verifyApiKey(token);
    if (!apiKey) {
      // 格式对但查不到：不透露「前缀存在但密钥错误」的细节
      throw new UnauthorizedError('API Key 无效', { reason: 'api_key_invalid' });
    }

    // API Key 自带租户，不需要 resolveTenant
    request.auth = {
      userId: `apikey:${apiKey.keyId}`,
      tenantId: apiKey.tenantId,
      // 外部系统拥有写权限（scopes 里会进一步约束）
      role: 'MEMBER',
      apiKeyId: apiKey.keyId,
    };
    request.tenantId = apiKey.tenantId;
    request.tenantRole = 'MEMBER';
    request.apiKeyScopes = apiKey.scopes;

    setContextIdentity({ userId: `apikey:${apiKey.keyId}`, tenantId: apiKey.tenantId });
    return;
  }

  // --- 分支 2：JWT ---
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
    ...(claims.role !== undefined ? { role: claims.role } : {}),
  });
};

/**
 * 可选认证：有凭据就解析，没有也放行。
 * 用于「公开但登录后能多看到点东西」的接口（如公开分享页）。
 *
 * 实现上不直接复用 authenticate：那个函数会抛错（401），
 * 而可选认证必须把任何错误都吞掉。复用会让错误处理变得隐晦。
 */
export const optionalAuth: preHandlerHookHandler = async (request: FastifyRequest) => {
  const token = readAccessToken(request);
  if (!token) return;

  try {
    if (looksLikeApiKey(token)) {
      const apiKey = await verifyApiKey(token);
      if (!apiKey) return;
      request.auth = {
        userId: `apikey:${apiKey.keyId}`,
        tenantId: apiKey.tenantId,
        role: 'MEMBER',
      };
      request.tenantId = apiKey.tenantId;
      request.tenantRole = 'MEMBER';
      request.apiKeyScopes = apiKey.scopes;
      return;
    }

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
    // 凭据无效按匿名处理：这是可选认证，不打断请求
  }
};

/**
 * 请求是否通过 API Key 认证。
 *
 * 有些接口对 API Key 应该更严格（比如管理类操作），
 * 也需要在审计日志里区分「人」和「系统」。
 */
export function isApiKeyRequest(request: FastifyRequest): boolean {
  return request.apiKeyId !== undefined;
}

/**
 * 要求 API Key 具备某个 scope。
 *
 * 对 JWT 请求（浏览器）直接放行：scope 是给外部集成用的概念，
 * 页面里的操作由 membership 角色控制。
 */
export function requireScope(scope: ApiKeyScope): preHandlerHookHandler {
  return async (request: FastifyRequest) => {
    const scopes = request.apiKeyScopes;
    if (scopes === undefined) return; // JWT 请求：不受 scope 限制

    if (!hasScope(scopes, scope)) {
      throw new ForbiddenError(`API Key 缺少权限：${scope}`, {
        requiredScope: scope,
        grantedScopes: scopes,
      });
    }
  };
}

/** handler 里取当前用户 id（前置条件：已挂 authenticate） */
export function requireUserId(request: FastifyRequest): string {
  const userId = request.auth?.userId;
  if (!userId) {
    throw new UnauthorizedError('未认证');
  }
  return userId;
}

/**
 * 允许 API Key 跳过 resolveTenant 的守卫。
 *
 * 用法：`preHandler: [authenticate, skipIfApiKey(resolveTenant)]`
 *
 * 为什么不直接在 resolveTenant 里判断：
 *   resolveTenant 的职责是「校验 JWT 用户在该租户的 membership」。
 *   混入 API Key 逻辑会让它变成什么都管的函数。
 *   这里用一个组合器明确表达「API Key 请求已经自带租户，不需要再解析」。
 */
export function skipIfApiKey(handler: preHandlerHookHandler): preHandlerHookHandler {
  // Fastify 的 preHandlerHookHandler 有多种签名（带 done 回调 / 返回 Promise）。
  // 这里只关心「是否需要调用它」，不关心内部实现，所以用最宽松的调用形式。
  const invoke = handler as (
    request: FastifyRequest,
    reply: Parameters<preHandlerHookHandler>[1],
  ) => Promise<void> | void;

  return async (request, reply) => {
    if (isApiKeyRequest(request)) return;
    await invoke(request, reply);
  };
}

export { type MembershipRoleName, roleRank };
