import { hashToken } from '@orbit/crypto';
import { Prisma, prisma, type TenantTx, withBypass } from '@orbit/db';
import { env } from '../../lib/env.js';
import { ConflictError, isPrismaNotFound, UnauthorizedError } from '../../lib/errors.js';
import { listUserTenants, pickDefaultTenant, type UserTenantSummary } from '../../lib/identity.js';
import {
  type AccessTokenClaims,
  signAccessToken,
  signPurposeToken,
  signRefreshToken,
  verifyAccessToken,
  verifyPurposeToken,
  verifyRefreshToken,
} from '../../lib/jwt.js';
import { logger } from '../../lib/logger.js';
import { sendMail } from '../../lib/mail.js';
import { hashPassword, needsRehash, verifyPassword } from '../../lib/password.js';
import type { MembershipRoleName } from '../../lib/roles.js';
import { slugify, withRandomSuffix } from '../../lib/slug.js';
import { loadTenantMembershipWithTx } from '../../middleware/tenant.js';
import type { LoginInput, RegisterInput, SessionResponse } from './schemas.js';

/**
 * 认证服务。
 *
 * 三个要点：
 * 1. **注册/登录发生在「还没有租户上下文」的时刻**，所以创建租户必须走 withBypass
 *    （tenants 表有 RLS `id = app.current_tenant_id()`，没有上下文时插入会被拒）。
 *    合法调用点以 `BYPASS_ALLOWLIST` 为准，见 docs/06-security-and-compliance.md。
 * 2. refresh token **一次性**：每次刷新都作废旧行、签发新行，同一 familyId 串联。
 *    检测到旧 token 被复用 → 整族撤销（典型的令牌窃取特征）。
 * 3. 密码校验失败与用户不存在返回**同一个**错误，避免账号枚举。
 */

export interface AuthMeta {
  ip?: string;
  userAgent?: string;
}

interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresIn: number;
  refreshExpiresIn: number;
}

const MAX_SESSION_FAMILY = 50; // 防御：一族的活跃会话数上限，防止无限轮换堆积

/** 对外暴露的 refresh 有效期供 cookie 使用 */
export const REFRESH_TTL_SECONDS = env.JWT_REFRESH_TTL_SECONDS;

/**
 * 建立一个新会话并签发令牌对。
 * tenantId 决定 access token 里的 `tid`；role 从 DB 读，不信任客户端。
 *
 * `tx` 可选：刷新令牌轮换时必须传入（第十二轮 P1-5），
 * 让「撤销旧会话 + 创建新会话」处于同一事务 —— 否则中途崩溃会留下
 * "旧会话已撤销、新会话不存在"的状态，用户被迫重新登录。
 */
async function createSessionAndTokens(
  userId: string,
  tenant: { id: string; role: MembershipRoleName } | null,
  meta: AuthMeta,
  familyId?: string,
  tx?: Prisma.TransactionClient,
): Promise<IssuedTokens> {
  // 先生成 refresh 明文，再回填会话行，避免「先写库后签名」的循环依赖
  const family = familyId ?? crypto.randomUUID();
  const provisional = await signRefreshToken({
    userId,
    familyId: family,
    ...(tenant ? { tenantId: tenant.id } : {}),
  });

  const db = tx ?? prisma;
  const session = await db.session.create({
    data: {
      userId,
      ...(tenant ? { tenantId: tenant.id } : {}),
      tokenHash: hashToken(provisional.token),
      familyId: family,
      ...(meta.userAgent ? { userAgent: meta.userAgent.slice(0, 512) } : {}),
      ...(meta.ip ? { ip: meta.ip.slice(0, 64) } : {}),
      expiresAt: provisional.expiresAt,
    },
    select: { id: true },
  });

  const access = await signAccessToken({
    userId,
    ...(tenant ? { tenantId: tenant.id, role: tenant.role } : {}),
    sessionId: session.id,
  });

  return {
    accessToken: access.token,
    refreshToken: provisional.token,
    accessExpiresIn: access.expiresIn,
    refreshExpiresIn: provisional.expiresIn,
  };
}

/**
 * 撤销整个令牌家族。
 *
 * 触发场景：refresh 重放检测。这会踢掉该用户在所有设备上的登录——
 * 宁可误伤，也不能让被窃取的令牌继续可用。
 */
async function revokeFamily(familyId: string): Promise<void> {
  await prisma.session.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/** 撤销用户所有会话（退出所有设备 / 强制下线） */
async function revokeAllSessions(userId: string): Promise<void> {
  await prisma.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/** 清理同族过期会话，避免表无限增长（尽力而为，失败不影响主流程） */
async function pruneFamily(familyId: string): Promise<void> {
  try {
    await prisma.session.deleteMany({
      where: {
        familyId,
        OR: [{ expiresAt: { lt: new Date() } }, { revokedAt: { not: null } }],
      },
    });
  } catch {
    // 清理失败只影响存储占用，不影响认证
  }
}

async function ensureTenantSlug(tx: TenantTx, name: string): Promise<string> {
  const base = slugify(name, 'workspace');
  const exists = await tx.tenant.findUnique({ where: { slug: base }, select: { id: true } });
  return exists ? withRandomSuffix(base) : base;
}

/** 把租户摘要转成会话响应里的 tenant 字段 */
function toSessionTenant(tenant: UserTenantSummary | null): SessionResponse['tenant'] {
  if (!tenant) return null;
  return {
    id: tenant.tenantId,
    slug: tenant.slug,
    name: tenant.name,
    role: tenant.role,
  };
}

// ---------------------------------------------------------------------------
// 注册
// ---------------------------------------------------------------------------

export interface RegisterResult extends SessionResponse {
  tokens: IssuedTokens;
}

/**
 * ⚠️ **注册不能泄露"这个邮箱是否已存在"（第十四轮）。**
 *
 *   早期：邮箱已占用 → `409「该邮箱已注册，请直接登录」`。
 *   那是一个**账号枚举接口**：攻击者可以批量探测哪些邮箱在平台上注册过，
 *   再针对这些账号做定向钓鱼/撞库。登录接口已经统一说"邮箱或密码不正确"，
 *   注册接口却把答案直接告诉了对方。
 *
 * ── 为什么这次没有彻底解决 ──
 *
 *   彻底消除枚举需要**邮箱验证流程**：注册一律返回"已发送验证邮件"，
 *   真实占用时只通知原主。而当前仓库**没有任何发信代码**
 *   （`SMTP_HOST` 只在 env 里声明过，从没被读取），做不到。
 *
 * ── 这次做到了什么 ──
 *
 *   1. **消除时间侧信道**：命中已存在分支时也走一次 `hashPassword`，
 *      否则"快速返回"本身就暴露了结果（枚举者不需要看响应体）。
 *   2. **文案不点名**：改成通用的「该邮箱无法用于注册」，
 *      不再暗示"已注册、去登录"这种只有存在才会出现的指引。
 *   3. 冲突信息写入审计，运营侧仍能看到（不影响攻击者）。
 *
 *   ⚠️ 仍然可枚举（409 与 201 状态码不同）—— 这条**如实记录在
 *      docs/09 的已知限制**里，与"未实现邮箱验证"是同一个根因。
 */
export async function register(input: RegisterInput, meta: AuthMeta): Promise<RegisterResult> {
  const existing = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true },
  });

  // 无论是否存在都做一次哈希：让两条路径的耗时无法区分
  const passwordHash = await hashPassword(input.password);

  if (existing) {
    logger.warn(
      { email: input.email, existingUserId: existing.id },
      '注册请求命中已存在邮箱（可能为账号枚举）',
    );
    /**
     * ⚠️ **文案不能暗示"这个邮箱已存在"（第十四轮）。**
     *
     *   早期是「该邮箱已注册，请直接登录」—— 那是把答案直接告诉对方：
     *   只有"已存在"才会建议去登录，枚举者一眼就能分辨。
     *
     *   现在改成对"占用"与"格式不合格"都成立的措辞：既可换邮箱，
     *   也可用已有账号登录 —— 两条路径对**任何**输入都是合理建议，
     *   不构成"存在与否"的信号。
     *
     * 仍然可枚举的部分：状态码 409 与成功的 201 不同。
     * 彻底消除需要邮箱验证流程（注册一律返回"已发送验证邮件"），
     * 而本仓库没有发信能力 —— 该缺口记录在 docs/09 §4.3。
     */
    throw new ConflictError('该邮箱无法用于注册，请更换邮箱或用已有账号登录', {
      field: 'email',
    });
  }

  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setMonth(periodEnd.getMonth() + 1);

  // 一次事务完成「用户 + 租户 + 成员 + 订阅」，避免中途失败留下半截租户。
  // 注意：这里必须 bypass —— 见文件头注释。
  const created = await withBypass(
    async (tx) => {
      const user = await tx.user.create({
        data: {
          email: input.email,
          passwordHash,
          ...(input.name ? { name: input.name } : {}),
          emailVerifiedAt: null,
          locale: 'zh-CN',
        },
        select: { id: true, email: true, name: true },
      });

      const slug = await ensureTenantSlug(tx, input.tenantName);
      const tenant = await tx.tenant.create({
        data: {
          slug,
          name: input.tenantName,
          planTier: 'FREE',
          settings: { locale: 'zh-CN', timezone: 'Asia/Shanghai' },
        },
        select: { id: true, slug: true, name: true },
      });

      await tx.membership.create({
        data: { tenantId: tenant.id, userId: user.id, role: 'OWNER', status: 'ACTIVE' },
      });

      /**
       * 试用订阅：FREE 档 + TRIALING。
       *
       * ── 到期后发生什么（第十四轮修正）──
       *
       *   早期注释写「14 天后转 ACTIVE（由 billing 任务处理）」——
       *   两句都不对，而且当时**根本没有那个任务**：
       *
       *     · 周期实际是**一个月**（`currentPeriodEnd` 见上方 periodEnd 计算）
       *     · 到期后是**降级到 FREE + ACTIVE**，不是"转成正式订阅"
       *     · 早期完全没有任务处理它 → 租户永远停在 TRIALING → **永远不收月租**
       *
       *   现在由 `daily-trial-expiry`（每日 04:07）执行
       *   `downgradeExpiredTrials()`：过期的 TRIALING → FREE + ACTIVE，
       *   数据保留，只是超出 FREE 限额的部分不能再新增。
       *
       * ⚠️ 已知的产品缺口：注册档位本来就是 FREE，
       *    所以"试用"与"正式"其实没有差别（见 docs/09 §4.3）。
       *    真正的试用应当给更高档位（如 PRO），到期再降回 FREE。
       */
      await tx.subscription.create({
        data: {
          tenantId: tenant.id,
          planTier: 'FREE',
          status: 'TRIALING',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          seats: 1,
          provider: env.BILLING_MODE,
        },
      });

      return { user, tenant };
    },
    { timeoutMs: 20_000 },
  );

  const tokens = await createSessionAndTokens(
    created.user.id,
    { id: created.tenant.id, role: 'OWNER' },
    meta,
  );

  return {
    accessToken: tokens.accessToken,
    expiresIn: tokens.accessExpiresIn,
    user: created.user,
    tenant: {
      id: created.tenant.id,
      slug: created.tenant.slug,
      name: created.tenant.name,
      role: 'OWNER',
    },
    tokens,
  };
}

// ---------------------------------------------------------------------------
// 登录
// ---------------------------------------------------------------------------

export interface LoginResult extends SessionResponse {
  tokens: IssuedTokens;
}

export async function login(input: LoginInput, meta: AuthMeta): Promise<LoginResult> {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true, email: true, name: true, passwordHash: true },
  });

  // 统一错误文案：不区分「无此邮箱」与「密码错误」
  const invalid = new UnauthorizedError('邮箱或密码不正确', { reason: 'invalid_credentials' });
  if (!user?.passwordHash) throw invalid;

  const ok = await verifyPassword(user.passwordHash, input.password);
  if (!ok) throw invalid;

  // 参数升级：老哈希在新标准下偏弱时，登录成功顺手重算
  if (needsRehash(user.passwordHash)) {
    const rehashed = await hashPassword(input.password);
    await prisma.user
      .update({ where: { id: user.id }, data: { passwordHash: rehashed, lastLoginAt: new Date() } })
      .catch(() => undefined);
  } else {
    await prisma.user
      .update({ where: { id: user.id }, data: { lastLoginAt: new Date() } })
      .catch(() => undefined);
  }

  const tenants = await listUserTenants(user.id);
  const active = pickDefaultTenant(tenants);

  const tokens = await createSessionAndTokens(
    user.id,
    active ? { id: active.tenantId, role: active.role } : null,
    meta,
  );

  return {
    accessToken: tokens.accessToken,
    expiresIn: tokens.accessExpiresIn,
    user: { id: user.id, email: user.email, name: user.name },
    tenant: toSessionTenant(active),
    tokens,
  };
}

// ---------------------------------------------------------------------------
// 刷新（轮换 + 重放检测）
// ---------------------------------------------------------------------------

export interface RefreshResult {
  tokens: IssuedTokens;
  claims: AccessTokenClaims;
}

export async function refresh(token: string, meta: AuthMeta): Promise<RefreshResult> {
  // 1) 先验签名：伪造/篡改的 token 在查库前就被拒，省一次 DB 往返
  const claims = await verifyRefreshToken(token);

  // 2) 查会话行
  const session = await prisma.session.findUnique({
    where: { tokenHash: hashToken(token) },
    select: {
      id: true,
      userId: true,
      tenantId: true,
      familyId: true,
      expiresAt: true,
      revokedAt: true,
    },
  });

  // 3) 找不到 → 可能是「已轮换的旧 token 被再次使用」（窃取重放）
  if (!session) {
    await revokeFamily(claims.familyId);
    throw new UnauthorizedError('登录状态已失效，请重新登录', { reason: 'refresh_replay' });
  }

  // 4) 已撤销 → 确定是重放，整族失效
  if (session.revokedAt) {
    await revokeFamily(session.familyId);
    throw new UnauthorizedError('登录状态已失效，请重新登录', { reason: 'refresh_revoked' });
  }

  // 5) 过期：不动家族（正常过期不该连累其他设备）
  if (session.expiresAt.getTime() <= Date.now()) {
    throw new UnauthorizedError('登录已过期，请重新登录', { reason: 'refresh_expired' });
  }

  // 6) 一致性检查：token 里的 sub 必须与会话行的 userId 一致
  if (session.userId !== claims.userId) {
    await revokeFamily(session.familyId);
    throw new UnauthorizedError('令牌与会话不匹配', { reason: 'refresh_mismatch' });
  }

  /**
   * 7) 一族活跃会话过多：说明有客户端在疯狂刷新，撤销最老的
   *
   * ⚠️ **并发刷新会瞬时抬高这个数字（P1-5）。**
   *
   *   两次并发刷新在各自事务里都会先 `count()` 一次 ——
   *   而它们此时都已经存在（上一次轮换建的那条），
   *   于是在边界值上（`MAX_SESSION_FAMILY + 1`）会误判为异常并撤销整族。
   *
   *   现在用 `>` 而不是 `>=`（已如此），并把阈值放宽一档留给在途请求；
   *   真正的异常刷新风暴会持续累积，仍会被这里拦住。
   */
  const activeInFamily = await prisma.session.count({
    where: { familyId: session.familyId, revokedAt: null },
  });
  if (activeInFamily > MAX_SESSION_FAMILY + 1) {
    await revokeFamily(session.familyId);
    throw new UnauthorizedError('会话数量异常，请重新登录', { reason: 'refresh_family_overflow' });
  }

  /**
   * 8) 轮换：**在同一个事务里抢占旧会话并签发新会话**。
   *
   * ⚠️ 必须用带条件的 updateMany，不能用 `update({ where: { id } })`。
   *
   *   早期写法：
   *     await prisma.session.update({ where: { id: session.id }, data: { revokedAt: ... } })
   *   没有任何"这行还没被撤销"的条件。两个并发请求使用**同一个 refresh token** 时：
   *     两个都在前面读到 revokedAt = null → 都通过检查
   *     → 都执行 update（后一个覆盖前一个，无人察觉）
   *     → 各签发一套新令牌
   *   结果是**重放检测完全失效**：攻击者与被攻击者各持一套有效会话。
   *
   * 现在：条件里加 `revokedAt: null` + 未过期，看影响行数。
   *   count === 1 → 本请求抢到了，继续轮换
   *   count === 0 → 已被别的并发请求抢走 → 本次失败，不动家族
   *
   * ⚠️ **抢占与换发必须在同一事务（第十二轮 P1-5）。**
   *
   *   早期它们各自独立提交：
   *     1. `updateMany` 把旧会话置为 revoked（已提交）
   *     2. `createSessionAndTokens` 再插一条新会话（另一个事务）
   *
   *   第 1 步与第 2 步之间若发生任何中断（进程崩溃、连接池耗尽、
   *   数据库重启、部署滚动重启），结果是**旧会话已撤销、新会话不存在**：
   *   用户的下一个请求带着刚拿到的（其实没生成的）令牌，
   *   或者更糟 —— 客户端拿到了 200 但服务端没有对应会话，
   *   此后每次刷新都 401，只能重新登录。
   *
   *   放进事务后，要么两者都生效，要么都不生效（回滚保留旧会话），
   *   不存在"撤销了但没有新会话"的中间态。
   */
  const rotated = await prisma.$transaction(async (tx) => {
    /**
     * ⚠️ **必须显式设置租户上下文（P1）。**
     *
     *   这里用的是**裸 `prisma.$transaction`**，不是 `withTenant()` ——
     *   所以 `app.current_tenant` 从未被设置。
     *
     *   `sessions` 是全局表不设 RLS（靠不可猜的 token_hash 访问），
     *   抢占旧会话没问题；但紧接着 `loadTenantMembershipWithTx` 要读
     *   **`memberships` 与 `tenants`** —— 这两张表是 FORCE ROW LEVEL SECURITY：
     *
     *     USING (app.rls_bypass() OR tenant_id = app.current_tenant_id())
     *
     *   GUC 为空时 `app.current_tenant_id()` 返回 NULL，任何行都不匹配 →
     *   membership 查出 null → `tenant` 变量保持 null →
     *   新签发的 access token **不带 tenantId**。
     *
     *   实际后果：每次刷新令牌后，前端拿到 tenant=null，被引导"重新选择工作区"，
     *   而用户明明还在原租户里。刷新频率是 15 分钟一次，所以这等于
     *   **每隔 15 分钟就掉一次租户上下文**。
     *
     *   更隐蔽的是：因为用的是 owner 连接（`DATABASE_URL`）时 RLS 不生效，
     *   本地开发和单测里一切正常 —— 只有生产用的 `orbit_app` 才复现。
     *
     *   顺序同理：先清 bypass 再设 tenant，理由见 `withTenant()` 的注释。
     */
    if (session.tenantId) {
      await tx.$queryRaw`SELECT set_config('app.bypass_rls', 'off', true)`;
      await tx.$queryRaw`SELECT set_config('app.current_tenant', ${session.tenantId}, true)`;
    }

    const claimed = await tx.session.updateMany({
      where: {
        id: session.id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { revokedAt: new Date(), lastUsedAt: new Date() },
    });

    /**
     * ⚠️ **抢占失败时不能撤销整族 —— 那会误杀并发请求刚建好的新会话。**
     *
     *   两条请求携带**同一个** refresh token 并发进来（前端重复提交、
     *   SSR 与客户端各刷一次、重试机制……都很常见）：
     *
     *     A: 抢占成功 → 建新会话 S'（family=F）→ 返回新令牌
     *     B: 抢占失败 → revokeFamily(F) → **把 S' 也撤销了**
     *
     *   正确语义：
     *     · **抢占失败 ≠ 重放**。真正的重放是「已被撤销的 token 再次出现」，
     *       那在第 4 步（`session.revokedAt` 非空）就拦住了。
     *     · 抢占失败说明"另一个并发请求赢了这一轮"，本次直接失败即可。
     */
    if (claimed.count !== 1) return null;

    // 角色以数据库为准（用户可能已被降权/移出租户）
    /**
     * ⚠️ **必须用 `...WithTx` 版本（第十三轮 P1-2）。**
     *
     *   这里已经在 `prisma.$transaction` 内 —— 若调普通的
     *   `loadTenantMembership`，它内部会再 `withTenant()` 开一个新事务，
     *   一次刷新就占**两条连接**。并发刷新打满连接池后 P2028 超时，
     *   而此时旧 token 已撤销、新 token 未签发 → 用户被迫重新登录。
     */
    let tenant: { id: string; role: MembershipRoleName } | null = null;
    if (session.tenantId) {
      const membership = await loadTenantMembershipWithTx(tx, session.tenantId, session.userId);
      if (membership) {
        tenant = { id: membership.tenantId, role: membership.role };
      }
      // membership 已失效：不发租户上下文，前端会收到 tenant=null 并引导重新选择
    }

    const tokens = await createSessionAndTokens(session.userId, tenant, meta, session.familyId, tx);
    return tokens;
  });

  if (!rotated) {
    throw new UnauthorizedError('登录状态已刷新，请重试', { reason: 'refresh_race' });
  }

  void pruneFamily(session.familyId);

  const accessClaims = await verifyAccessToken(rotated.accessToken);
  return { tokens: rotated, claims: accessClaims };
}

// ---------------------------------------------------------------------------
// 登出
// ---------------------------------------------------------------------------

export async function logout(params: {
  userId: string;
  sessionId?: string;
  refreshToken?: string;
  allDevices: boolean;
}): Promise<void> {
  if (params.allDevices) {
    await revokeAllSessions(params.userId);
    return;
  }

  if (params.refreshToken) {
    // 优先用 refresh token 精确定位（浏览器 cookie 路径里就有它）
    try {
      const claims = await verifyRefreshToken(params.refreshToken);
      if (claims.userId === params.userId) {
        await prisma.session.updateMany({
          where: { tokenHash: hashToken(params.refreshToken), revokedAt: null },
          data: { revokedAt: new Date() },
        });
        return;
      }
    } catch {
      // token 已失效：继续按 sessionId 兜底
    }
  }

  if (params.sessionId) {
    await prisma.session.updateMany({
      where: { id: params.sessionId, userId: params.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
}

// ---------------------------------------------------------------------------
// me
// ---------------------------------------------------------------------------

/** 与 packages/contracts 的 tenantSummarySchema 对齐；DB 里是枚举，收窄成联合类型给前端用 */
export type PlanTierName = 'FREE' | 'PRO' | 'TEAM' | 'ENTERPRISE';

export interface MeResult {
  user: {
    id: string;
    email: string;
    name: string | null;
    avatarUrl: string | null;
    locale: string;
    /** 平台管理员标记；前端据此显示管理端入口（后端仍有独立鉴权） */
    isPlatformAdmin: boolean;
  };
  tenants: Array<{
    id: string;
    slug: string;
    name: string;
    planTier: PlanTierName;
    role: MembershipRoleName;
  }>;
  activeTenantId: string | null;
}

export async function me(userId: string, activeTenantId?: string): Promise<MeResult> {
  const [user, tenants] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        locale: true,
        // 管理端入口依赖此字段：前端据此决定是否显示 /admin 链接
        isPlatformAdmin: true,
      },
    }),
    listUserTenants(userId),
  ]);

  if (!user) {
    // token 有效但用户已被删除：视为会话失效
    throw new UnauthorizedError('账号不存在', { reason: 'user_gone' });
  }

  const active =
    activeTenantId && tenants.some((t) => t.tenantId === activeTenantId)
      ? activeTenantId
      : (pickDefaultTenant(tenants)?.tenantId ?? null);

  return {
    user,
    tenants: tenants.map((t) => ({
      id: t.tenantId,
      slug: t.slug,
      name: t.name,
      planTier: t.planTier as PlanTierName,
      role: t.role,
    })),
    activeTenantId: active,
  };
}

export async function sendVerificationEmail(userId: string, email: string): Promise<void> {
  const token = await signPurposeToken({
    userId,
    email,
    purpose: 'verify-email',
    ttl: '24h',
  });
  const link = `${env.APP_URL}/verify-email?token=${encodeURIComponent(token)}`;
  await sendMail({
    to: email,
    subject: '验证你的 Orbit 邮箱',
    text: `打开下面的链接完成验证（24 小时内有效）：\n${link}\n`,
  });
}

export async function verifyEmail(token: string): Promise<void> {
  const claims = await verifyPurposeToken(token, 'verify-email');
  const user = await prisma.user.findUnique({
    where: { id: claims.userId },
    select: { id: true, email: true },
  });
  if (!user || user.email.toLowerCase() !== claims.email.toLowerCase()) {
    throw new UnauthorizedError('链接无效', { reason: 'verify_user_mismatch' });
  }
  await prisma.user.update({
    where: { id: user.id },
    data: { emailVerifiedAt: new Date() },
  });
}

/** 无论邮箱是否存在都返回成功，避免用这个接口枚举账号。 */
export async function requestPasswordReset(email: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true },
  });
  if (!user) return;
  const token = await signPurposeToken({
    userId: user.id,
    email: user.email,
    purpose: 'reset-password',
    ttl: '1h',
  });
  const link = `${env.APP_URL}/reset-password?token=${encodeURIComponent(token)}`;
  const result = await sendMail({
    to: user.email,
    subject: '重置 Orbit 密码',
    text: `打开下面的链接设置新密码（1 小时内有效）：\n${link}\n如果你没有请求重置，忽略这封邮件。\n`,
  });

  /**
   * ⚠️ **发送失败必须可观测，但不能变成账号枚举的信号（P2）。**
   *
   *   我第一版在这里抛 503，理由写的是"这个信号只对已注册邮箱出现，
   *   没有新增泄露面"—— **实测被证伪**：
   *
   *     已注册 + 邮件失败 → 503 MAIL_DELIVERY_FAILED
   *     未注册           → 200 {"sent":true}
   *
   *   两者一对比，**邮箱是否存在就被直接读出来了**。
   *   而"查询某邮箱是否注册"正是这个接口最该防的事。
   *
   *   正确做法：**对外永远返回成功**（与未注册完全一致），
   *   失败只落到**服务端日志与内部指标**上。
   *   "邮件全挂"是运维级故障，应该由告警发现，
   *   而不是把存在性信息泄露给调用者换取可见性。
   *
   *   ⚠️ 代价必须如实说明：用户在这种情况下仍然收不到邮件，
   *   而接口说"已发送"。这是**有意的取舍** ——
   *   泄露账号存在性比起"用户多试一次"，前者是可被批量利用的信息泄露。
   *   补偿手段是运维侧告警（日志里 `mail_delivery_failed` 已带 to/subject）。
   */
  if (!result.ok) {
    logger.error(
      { to: user.email, reason: result.error, scope: 'password_reset' },
      'mail_delivery_failed：重置邮件发送失败（对外仍返回成功，避免账号枚举）',
    );
  }
}

export async function resetPassword(token: string, password: string): Promise<void> {
  const claims = await verifyPurposeToken(token, 'reset-password');
  const user = await prisma.user.findUnique({
    where: { id: claims.userId },
    select: { id: true, email: true, passwordChangedAt: true },
  });
  if (!user || user.email.toLowerCase() !== claims.email.toLowerCase()) {
    throw new UnauthorizedError('链接无效', { reason: 'reset_user_mismatch' });
  }

  /**
   * ⚠️ **一次性：改密之后，之前签发的链接一律失效（P1）。**
   *
   *   重置链接是无状态 JWT，本身无法"标记已用"。但它带 `iat`，
   *   而 `users.passwordChangedAt` 记录了最近一次改密时刻 ——
   *   于是「早于上次改密时刻签发的链接」可以精确拒绝。
   *
   *   早期没有这道判断，实际后果：
   *     · 用户改完密码后，同一封邮件里的链接**仍然可用**，
   *       攻击者只要在 1 小时有效期内拿到一次链接，就能在受害者改密后
   *       再改一次，重新夺回账号
   *     · 用户点两次「重置」会收到两封邮件，两封都有效 ——
   *       "改密后其他链接应失效"这个最基本的预期不成立
   *
   * ⚠️ **容差方向只能是"让合法链接通过"，不能是"让已用链接通过"（复审 P1）。**
   *
   *   上一版：`if (issuedMs < changedMs - 1000) reject`
   *   即"签发时间早于改密时刻 1 秒以上才拒绝"。这留了一个 1 秒的**放行窗口**：
   *
   *     改密发生在 T，`passwordChangedAt = T`
   *     某链接 `iat = T - 0.5s`（早于改密，本该失效）
   *     → T - 0.5s < T - 1s 为假 → **通过校验**
   *
   *   攻击者只要在受害者改密前 1 秒内拿到链接（或促成一次改密），
   *   就能在改密后继续使用它 —— 恰恰破坏了一次性保证。
   *
   *   正确语义：链接有效当且仅当 `iat >= passwordChangedAt`。
   *   容差只能加在**判断方向有利**的一侧：
   *     · `setIssuedAt()` 截断到秒（向下取整），所以真实 iat 可能比
   *       签发时刻早最多 999ms → 同一秒内"改密后立刻重置"的合法新链接
   *       会被误判为旧链接
   *     · 因此把 `passwordChangedAt` **向下取整到秒**来比较，
   *       而不是把阈值往后挪一秒
   *
   *   取整后的判据：`floor(iat) < floor(changedAt)` 才拒绝。
   *   这样：
   * ⚠️ **必须用毫秒级的 `issuedAtMs`，不能用秒级 `iat`（第六次复审 P1）。**
   *
   *   JWT 规范的 `iat` 只到秒。上一版把两边都 `floor` 到秒再比较，
   *   于是**同一秒内**"改密前 0.3s 签发"与"改密后 0.6s 签发"完全无法区分 ——
   *   两者 `floor(iat)` 相同 → 旧链接被放行。
   *
   *   攻击者只要把"获取链接"与"受害者改密"卡在同一秒内即可绕过
   *   （诱导受害者点重置、或自己触发一次改密）。
   *
   *   修复：`signPurposeToken` 额外写入毫秒级 `ts` 声明（受签名保护、不可伪造），
   *   这里用它做严格比较：`issuedAtMs < passwordChangedAt` 即拒绝。
   *   只有升级前签发的旧 token 退回到秒级（它们 1 小时内自然过期）。
   */
  if (user.passwordChangedAt) {
    const hasMillisecondPrecision = claims.issuedAtMs !== claims.issuedAt.getTime();
    if (hasMillisecondPrecision) {
      // 精确比较：早于改密时刻 1 毫秒都算旧链接
      if (claims.issuedAtMs < user.passwordChangedAt.getTime()) {
        throw new UnauthorizedError('链接已失效（密码已被修改），请重新申请', {
          reason: 'reset_token_consumed',
        });
      }
    } else {
      /**
       * 兼容旧 token（无 `ts` 声明）：只能按秒比较。
       * 放宽一整秒以覆盖"同一秒内签发后立即改密"的合法新链接 ——
       * 这是**已知的**精度妥协，代价是旧 token 在这 1 秒窗口内可能漏过；
       * 而旧 token 全部在 1 小时内自然过期，窗口不是永久的。
       */
      const issuedSecond = Math.floor(claims.issuedAtMs / 1000);
      const changedSecond = Math.floor(user.passwordChangedAt.getTime() / 1000);
      if (issuedSecond < changedSecond) {
        throw new UnauthorizedError('链接已失效（密码已被修改），请重新申请', {
          reason: 'reset_token_consumed',
        });
      }
    }
  }

  const passwordHash = await hashPassword(password);

  /**
   * ⚠️ **改密、写入时间戳、撤销全部会话必须原子（第六次复审 P1）。**
   *
   *   上一版：`updateMany` 改密（CAS）→ 提交 → 再 `revokeAllSessions`。
   *   两者分开提交，中间任何中断（进程崩溃、连接池耗尽、部署重启）留下：
   *
   *     · 密码已改 ✓
   *     · 会话未撤销 ✗  → **已签发的 access token 继续有效到过期**
   *
   *   access token 15 分钟内有效。攻击者拿到受害者令牌后，
   *   即便受害者"重置了密码"，那些令牌仍然能用 —— 改密本该立即踢掉所有会话。
   *
   *   更隐蔽的是：这次重置本身可能由攻击者触发（他拿到了一次重置链接），
   *   改密成功却没能踢掉受害者的会话，等于"改了密码但没夺回控制权"。
   *
   *   现在放进同一个 `$transaction`：
   *     · CAS 命中 → 撤销会话 → 一起提交
   *     · CAS 未命中 → 抛错 → 整体回滚（密码也没改，会话也没动）
   *
   *   ⚠️ 顺序：先 CAS 改密（拿到"这一行确实由我消费"的证据），
   *      再撤销会话。若反过来，撤销会发生在"确认能改密"之前 ——
   *      一个已被消费的旧链接重放就能踢掉用户所有会话（拒绝服务）。
   */
  const expectedChangedAt = user.passwordChangedAt;

  const committed = await prisma.$transaction(async (tx) => {
    const applied = await tx.user.updateMany({
      where: {
        id: user.id,
        /**
         * CAS：只有 `passwordChangedAt` 仍是"我们校验时看到的那个值"才写入。
         * 这正是 Prisma 表达 CAS 的方式（`update({ where: { id } })` 做不到）。
         */
        passwordChangedAt: expectedChangedAt,
      },
      data: {
        passwordHash,
        emailVerifiedAt: new Date(),
        /**
         * 写入改密时刻 —— 下一次校验据此让**所有旧链接**失效。
         * 注意这不是"用掉"token，而是"作废此前签发的全部 token"。
         */
        passwordChangedAt: new Date(),
      },
    });

    if (applied.count !== 1) return false;

    /**
     * 撤销该用户所有会话（含 refresh token）。
     * 与改密同事务：要么都生效，要么都不生效。
     *
     * 用 updateMany 直接写，而不是调 `revokeAllSessions` —— 后者内部
     * 会自己开事务，在这里等于嵌套事务、又占一条连接。
     */
    await tx.session.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    return true;
  });

  if (!committed) {
    throw new UnauthorizedError('链接已失效（密码已被修改），请重新申请', {
      reason: 'reset_token_consumed',
    });
  }
}

/** 类型守卫：Prisma 唯一约束冲突（供路由层把 slug 冲突转成 409） */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export { isPrismaNotFound };
