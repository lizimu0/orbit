import { hashToken } from '@orbit/crypto';
import { prisma, withBypass, withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AUDIT_ACTIONS } from '../../lib/audit.js';
import { setTenantCookie } from '../../lib/cookies.js';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { assertResourceQuota } from '../../lib/quota.js';
import { authenticate, requireUserId } from '../../middleware/auth.js';

/**
 * 接受邀请。
 *
 * ── 三种身份状态，每种处理不同 ──
 *
 * 1. **已登录，且邮箱匹配** → 直接加入，无需密码
 * 2. **已登录，但邮箱不匹配** → **拒绝**。
 *    这是关键的安全判断：不能因为拿到了链接就把别人的邀请绑到自己账号上。
 *    （否则 A 把邀请链接转发给 B，B 就能以 A 的身份进入租户。）
 * 3. **未登录** → 需要先注册或登录，再回到这个接口
 *
 * ── 另一个关键点：接口必须幂等且防重放 ──
 *
 *   acceptedAt 一旦写入就不再接受。同一 token 重复提交应返回「已接受」，
 *   而不是重复创建 membership 或报错。
 *
 * ── 为什么 token 用 hashToken 比对而非明文 ──
 *   库里只有哈希（与 API Key 同一策略）。明文只在邀请链接里出现一次。
 *   这样即使数据库泄露，攻击者也无法用邀请记录加入租户。
 */

const tokenSchema = z.object({
  token: z.string().min(10).max(200),
});

/** 邀请详情（接受前先展示「你要加入哪个工作区」） */
const previewSchema = z.object({
  tenantName: z.string(),
  tenantSlug: z.string(),
  email: z.string(),
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
  expiresAt: z.string().datetime(),
  /** 是否已过期 */
  expired: z.boolean(),
  /** 是否已被接受 */
  accepted: z.boolean(),
  invitedByName: z.string().nullable(),
});

export const invitationRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // -------------------------------------------------------------------------
  // 邀请预览（公开接口：让用户在注册前就知道邀请内容）
  // -------------------------------------------------------------------------
  router.get(
    '/invitations/preview',
    {
      schema: {
        tags: ['invitations'],
        summary: '查看邀请详情（无需登录）',
        description:
          '公开接口：拿到链接的人可以先看到「加入哪个工作区、什么角色、发给谁」。\n\n' +
          '**不返回任何租户数据**，只有名称与角色——避免链接泄露导致信息外泄。',
        querystring: tokenSchema,
        response: { 200: previewSchema },
      },
      // 公开接口也要限流：防止暴力枚举 token
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (request) => {
      const { token } = request.query;
      const tokenHash = hashToken(token);

      // 邀请查询发生在「还不知道租户」的时刻，必须 bypass RLS。
      // 这是合理的：token 本身就是凭证。
      const invitation = await withBypass((tx) =>
        tx.invitation.findUnique({
          where: { tokenHash },
          select: {
            email: true,
            role: true,
            expiresAt: true,
            acceptedAt: true,
            tenant: { select: { name: true, slug: true } },
            invitedBy: { select: { name: true, email: true } },
          },
        }),
      );

      if (!invitation) {
        throw new NotFoundError('邀请链接无效或已被撤销');
      }

      return {
        tenantName: invitation.tenant.name,
        tenantSlug: invitation.tenant.slug,
        email: invitation.email,
        role: invitation.role,
        expiresAt: invitation.expiresAt.toISOString(),
        expired: invitation.expiresAt.getTime() <= Date.now(),
        accepted: invitation.acceptedAt !== null,
        invitedByName: invitation.invitedBy?.name ?? invitation.invitedBy?.email ?? null,
      };
    },
  );

  // -------------------------------------------------------------------------
  // 接受邀请（需要登录）
  // -------------------------------------------------------------------------
  router.post(
    '/invitations/accept',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['invitations'],
        summary: '接受邀请',
        description:
          '**邮箱必须与邀请一致**。这是安全边界：不能因为拿到链接就把别人的邀请绑到自己账号上。\n\n' +
          '幂等：已接受的邀请重复提交会返回成功（不会重复创建成员关系）。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: tokenSchema,
        response: {
          200: z.object({
            tenantId: z.string(),
            tenantName: z.string(),
            tenantSlug: z.string(),
            role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
            alreadyMember: z.boolean(),
          }),
        },
      },
    },
    async (request, reply) => {
      const userId = requireUserId(request);

      const tokenHash = hashToken(request.body.token);

      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, name: true, emailVerifiedAt: true },
      });
      if (!user) throw new AppError('UNAUTHORIZED', '用户不存在', 401);
      if (!user.emailVerifiedAt) {
        throw new AppError(
          'EMAIL_NOT_VERIFIED',
          '接受邀请前需要先验证邮箱。请查收验证邮件，或登录后重新发送。',
          403,
        );
      }

      const invitation = await withBypass((tx) =>
        tx.invitation.findUnique({
          where: { tokenHash },
          select: {
            id: true,
            tenantId: true,
            email: true,
            role: true,
            expiresAt: true,
            acceptedAt: true,
            tenant: { select: { id: true, name: true, slug: true, status: true } },
          },
        }),
      );

      if (!invitation) {
        throw new NotFoundError('邀请链接无效或已被撤销');
      }

      /**
       * ⚠️ 租户必须处于 ACTIVE。
       *
       * 否则会出现荒谬场景：租户被平台停用（欠费/违规）后，
       * 管理员之前发出去的邀请仍然可以接受 —— 新成员加入一个
       * 已经不能使用的工作区，登录后才看到"已停用"。
       *
       * 这既是安全问题（停用应立即生效），也是体验问题。
       */
      if (invitation.tenant.status !== 'ACTIVE') {
        throw new AppError(
          'TENANT_INACTIVE',
          '该工作区已停用，无法接受邀请。请联系工作区管理员或平台支持。',
          403,
        );
      }

      // ── 安全边界：邮箱必须匹配 ──
      if (invitation.email.toLowerCase() !== user.email.toLowerCase()) {
        throw new AppError(
          'INVITATION_EMAIL_MISMATCH',
          `这个邀请是发给 ${invitation.email} 的。请用该邮箱的账号登录后再接受。`,
          403,
        );
      }

      // 幂等：已接受过 → 直接返回成功
      if (invitation.acceptedAt) {
        const existing = await withTenant(invitation.tenantId, async (tx) =>
          tx.membership.findFirst({
            where: { tenantId: invitation.tenantId, userId: user.id },
            select: { role: true },
          }),
        );
        return {
          tenantId: invitation.tenant.id,
          tenantName: invitation.tenant.name,
          tenantSlug: invitation.tenant.slug,
          role: existing?.role ?? invitation.role,
          alreadyMember: true,
        };
      }

      // 过期检查
      if (invitation.expiresAt.getTime() <= Date.now()) {
        throw new AppError('INVITATION_EXPIRED', '邀请已过期，请联系管理员重新发送', 410);
      }

      /**
       * ⚠️ **席位校验必须与成员写入在同一事务内（第十四轮）。**
       *
       *   早期在事务外调 `assertResourceQuota(..., 'seats', 1)`：
       *     · 它自己开一个事务 → 读到的"已用席位"是**那一刻**的快照
       *     · 两张**不同**的邀请并发接受时，各自都看到"还有一个空位"
       *     · 随后两个事务各自写入成员 → **席位超卖**
       *
       *   事务内的 `FOR UPDATE` 锁的是**邀请行**，只能串行化"同一张邀请"
       *   的重复提交，挡不住"不同邀请"的并发。
       *
       *   现在把校验搬进下面的租户事务，并额外锁 **tenants 行** ——
       *   同一租户的所有接受请求因此串行化，第二个会读到已经加进来的成员。
       *
       *   `alreadyMember` 的判断同样必须在锁内（它也是 TOCTOU）。
       */
      // ── 接受：席位校验 + 创建 membership + 标记 acceptedAt（同一事务）──
      const result = await withTenant(invitation.tenantId, async (tx) => {
        /**
         * 锁**租户行**：这是"同一租户的成员变更必须串行"的守卫。
         *
         * 用 `SELECT ... FOR UPDATE` 而不是 advisory lock：
         * 事务结束自动释放，不会出现"锁没释放"的悬挂状态。
         */
        await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${invitation.tenantId} FOR UPDATE`;
        /**
         * ⚠️ **必须锁住邀请行（P2）。**
         *
         *   上面的 `acceptedAt` 检查在事务外（第 103 行），是典型的 TOCTOU：
         *   两个并发请求同时通过检查 → 都进入这个事务
         *   → 都 try membership.create。
         *
         *   数据库层有 `(tenant_id, user_id)` 唯一约束兜底，所以**不会产生重复成员**
         *   —— 但第二个请求会拿到原始 Prisma 错误（P2002）→ 500。
         *   而第 25 行的设计意图明确写着「同一 token 重复提交应返回「已接受」」。
         *
         *   `FOR UPDATE` 让并发的接受请求串行化：
         *   第二个会等第一个提交，然后读到 acceptedAt 已写入、membership 已存在，
         *   走幂等分支返回 `alreadyMember: true`。
         */
        await tx.$queryRaw`SELECT id FROM invitations WHERE id = ${invitation.id} FOR UPDATE`;

        // 可能已经是成员（例如通过其他邀请加入过）→ 幂等
        const existing = await tx.membership.findFirst({
          where: { tenantId: invitation.tenantId, userId: user.id },
          select: { id: true, role: true },
        });

        if (existing) {
          await tx.invitation.update({
            where: { id: invitation.id },
            data: { acceptedAt: new Date() },
          });
          return { role: existing.role, alreadyMember: true };
        }

        /**
         * 席位校验：此时已持有租户行锁，且确认要新增成员。
         *
         * 传 `tx` 让它在**本事务**里读快照 —— 并发接受请求已被租户行锁
         * 串行化，第二个会读到第一个刚提交的成员，所以不会超卖。
         */
        await assertResourceQuota(invitation.tenantId, 'seats', 1, new Date(), tx);

        try {
          await tx.membership.create({
            data: {
              tenantId: invitation.tenantId,
              userId: user.id,
              role: invitation.role,
              status: 'ACTIVE',
            },
          });

          await tx.invitation.update({
            where: { id: invitation.id },
            data: { acceptedAt: new Date() },
          });

          await tx.auditLog.create({
            data: {
              tenantId: invitation.tenantId,
              actorType: 'user',
              actorUserId: user.id,
              action: AUDIT_ACTIONS.MEMBER_JOINED,
              resourceType: 'membership',
              resourceId: user.id,
              after: { role: invitation.role, viaInvitation: invitation.id } as never,
              ip: request.ip,
              userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
            },
          });

          return { role: invitation.role, alreadyMember: false };
        } catch (error) {
          /**
           * 唯一约束兜底：`(tenant_id, user_id)` 已存在。
           *
           * `FOR UPDATE` 只锁住**这一条邀请**，并发来自两个不同 token 时
           * 互不阻塞，仍可能同时走到 create。
           *
           * 此时不是错误 —— 用户已经是成员，正是幂等要的结果。
           * 不处理会变成 500，与第 25 行「重复提交应返回已接受」的设计意图相悖。
           */
          const isUniqueViolation =
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            (error as { code?: string }).code === 'P2002';

          if (!isUniqueViolation) throw error;

          const joined = await tx.membership.findFirst({
            where: { tenantId: invitation.tenantId, userId: user.id },
            select: { role: true },
          });
          await tx.invitation.update({
            where: { id: invitation.id },
            data: { acceptedAt: new Date() },
          });
          return { role: joined?.role ?? invitation.role, alreadyMember: true };
        }
      });

      // 自动切到新租户：用户刚加入，99% 的概率是想直接开始用
      setTenantCookie(reply, invitation.tenantId);
      // 刷新 token：membership 变了，前端需要新的租户列表
      // （这里只重设 tenant cookie，access token 里的 userId 不变，无需重签）

      return {
        tenantId: invitation.tenant.id,
        tenantName: invitation.tenant.name,
        tenantSlug: invitation.tenant.slug,
        role: result.role,
        alreadyMember: result.alreadyMember,
      };
    },
  );
};
