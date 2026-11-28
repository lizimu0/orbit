import { generateOneTimeToken } from '@orbit/crypto';
import { withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AUDIT_ACTIONS, recordAudit } from '../../lib/audit.js';
import { AppError, ConflictError, NotFoundError } from '../../lib/errors.js';
import { type MembershipRoleName, roleRank } from '../../lib/roles.js';
import { authenticate } from '../../middleware/auth.js';
import { requireRole, requireTenantId, resolveTenant } from '../../middleware/tenant.js';

/**
 * 成员与角色管理。
 *
 * ── 三条不可违反的约束 ──
 *
 * 1. **不能移除/降级最后一个 OWNER**
 *    否则租户会失去管理能力，且**无法自救**（没有人能再授权别人）。
 *    这是 SaaS 里最经典的「把自己锁在门外」问题。
 *
 * 2. **不能改自己的角色**
 *    即使还有其他 OWNER，也禁止自我降级——
 *    这是防止误操作（点错一下就发现自己没权限了）。
 *    需要降级自己时，让另一个 OWNER 来操作。
 *
 * 3. **邮箱重复邀请要幂等**
 *    同一邮箱重复邀请应返回既有邀请（或重新发送），而不是产生多条。
 */

const roleSchema = z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']);

const memberSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
  status: z.enum(['INVITED', 'ACTIVE', 'SUSPENDED']),
  joinedAt: z.string().datetime(),
  lastLoginAt: z.string().datetime().nullable(),
});

export const memberRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // -------------------------------------------------------------------------
  // 成员列表
  // -------------------------------------------------------------------------
  router.get(
    '/members',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['members'],
        summary: '成员列表',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            items: z.array(memberSchema),
            /** 当前操作者自己的 userId，前端用来禁用「对自己操作」的按钮 */
            currentUserId: z.string(),
            /** 是否还有其它 OWNER（决定能否降级自己） */
            hasOtherOwner: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const currentUserId = request.auth?.userId ?? '';

      return withTenant(tenantId, async (tx) => {
        const rows = await tx.membership.findMany({
          where: { tenantId },
          orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
          select: {
            userId: true,
            role: true,
            status: true,
            createdAt: true,
            user: { select: { email: true, name: true, lastLoginAt: true } },
          },
        });

        const owners = rows.filter((row) => row.role === 'OWNER' && row.status === 'ACTIVE');

        return {
          items: rows.map((row) => ({
            userId: row.userId,
            email: row.user.email,
            name: row.user.name,
            role: row.role,
            status: row.status,
            joinedAt: row.createdAt.toISOString(),
            lastLoginAt: row.user.lastLoginAt?.toISOString() ?? null,
          })),
          currentUserId,
          hasOtherOwner: owners.some((owner) => owner.userId !== currentUserId),
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 邀请成员
  // -------------------------------------------------------------------------
  router.post(
    '/members/invitations',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['members'],
        summary: '邀请成员',
        description:
          '返回 `token` 是邀请链接的凭据（仅此一次）。\n\n' +
          '**只有 OWNER 能邀请 OWNER**——否则 ADMIN 可以自我提权。\n\n' +
          '同一邮箱重复邀请会返回既有邀请（幂等）。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          email: z.string().email(),
          role: roleSchema.default('MEMBER'),
        }),
        response: {
          201: z.object({
            invitationId: z.string(),
            email: z.string(),
            role: roleSchema,
            expiresAt: z.string().datetime(),
            /** 邀请凭据，用于拼邀请链接；只出现一次 */
            token: z.string(),
            /** 是否复用了既有邀请 */
            reused: z.boolean(),
          }),
        },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);
      const actorUserId = request.auth?.userId;
      const actorRole = request.tenantRole ?? 'MEMBER';
      const { email, role } = request.body;

      // 只有 OWNER 能邀请 OWNER，否则 ADMIN 可自我提权
      if (role === 'OWNER' && actorRole !== 'OWNER') {
        throw new AppError('FORBIDDEN', '只有所有者可以邀请其他所有者', 403);
      }

      interface InviteResult {
        invitationId: string;
        email: string;
        role: 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';
        expiresAt: Date;
        token: string;
        reused: boolean;
      }

      const result = await withTenant<InviteResult>(tenantId, async (tx) => {
        const normalizedEmail = email.toLowerCase().trim();

        // 已是成员则报冲突
        const existingMember = await tx.membership.findFirst({
          where: { tenantId, user: { email: normalizedEmail } },
          select: { id: true },
        });
        if (existingMember) {
          throw new ConflictError('该邮箱已经是成员');
        }

        // 幂等：未过期的既有邀请直接复用
        const existingInvite = await tx.invitation.findFirst({
          where: {
            tenantId,
            email: normalizedEmail,
            acceptedAt: null,
            expiresAt: { gt: new Date() },
          },
          orderBy: { createdAt: 'desc' },
        });

        if (existingInvite) {
          // 复用时不返回 token——明文早已不在库里（只存哈希），无法重新给出。
          // 若用户确实需要链接，应「撤销并重新邀请」。
          return {
            invitationId: existingInvite.id,
            email: existingInvite.email,
            role: existingInvite.role,
            expiresAt: existingInvite.expiresAt,
            token: '',
            reused: true,
          };
        }

        const { token, hash } = generateOneTimeToken();
        const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);

        const invitation = await tx.invitation.create({
          data: {
            tenantId,
            email: normalizedEmail,
            role,
            tokenHash: hash,
            ...(actorUserId ? { invitedById: actorUserId } : {}),
            expiresAt,
          },
          select: { id: true, email: true, role: true, expiresAt: true },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            ...(actorUserId ? { actorUserId } : {}),
            action: AUDIT_ACTIONS.MEMBER_INVITED,
            resourceType: 'invitation',
            resourceId: invitation.id,
            after: { email: invitation.email, role: invitation.role } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        // 注意字段名：复用分支用 invitationId，这里必须同名，
        // 否则创建成功时前端拿到 undefined（真实发生过）。
        return {
          invitationId: invitation.id,
          email: invitation.email,
          role: invitation.role,
          expiresAt: invitation.expiresAt,
          token,
          reused: false,
        };
      });

      return reply.status(201).send({
        invitationId: result.invitationId,
        email: result.email,
        role: result.role,
        expiresAt: result.expiresAt.toISOString(),
        token: result.token,
        reused: result.reused,
      });
    },
  );

  // -------------------------------------------------------------------------
  // 修改角色
  // -------------------------------------------------------------------------
  router.patch(
    '/members/:userId',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['members'],
        summary: '修改成员角色',
        description:
          '**不能修改自己的角色**（防止误操作把自己锁在门外）。\n\n' +
          '**不能降级最后一个 OWNER**。\n\n' +
          '**只有 OWNER 能授予 OWNER**。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ userId: z.string().min(1) }),
        body: z.object({ role: roleSchema }),
        response: { 200: memberSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const actorUserId = request.auth?.userId;
      const actorRole = request.tenantRole ?? 'MEMBER';
      const { userId } = request.params;
      const { role } = request.body;

      // 约束 2：不能改自己
      if (userId === actorUserId) {
        throw new AppError(
          'CANNOT_MODIFY_SELF',
          '不能修改自己的角色。如需降级自己，请让另一位所有者操作。',
          400,
        );
      }

      // 只有 OWNER 能授予 OWNER（否则 ADMIN 可以把别人提成 OWNER 再让对方提自己）
      if (role === 'OWNER' && actorRole !== 'OWNER') {
        throw new AppError('FORBIDDEN', '只有所有者可以授予所有者角色', 403);
      }

      return withTenant(tenantId, async (tx) => {
        const target = await tx.membership.findFirst({
          where: { tenantId, userId },
          select: { id: true, role: true, status: true },
        });
        if (!target) throw new NotFoundError('成员不存在');

        /**
         * ⚠️ **纵向越权防护（P1-1）：改动 OWNER 需要 OWNER 身份。**
         *
         * 早期只拦了「把别人提升为 OWNER」（上一行的 role === 'OWNER' 检查），
         * 却**没有拦「把 OWNER 降级」**：
         *   ADMIN 可以把 OWNER 降为 VIEWER，甚至再自己接手 —— 租户被低权限者夺权。
         *
         * 同时保护「同级 ADMIN」：ADMIN 之间互相降级会造成权限混战，
         * 且降级者往往是利用 Admin 权限做越权。规则统一为**只能操作比自己低的角色**。
         *
         * roleRank 的语义：OWNER=3, ADMIN=2, MEMBER=1, VIEWER=0
         *   → 只能改 roleRank(target) < roleRank(actor) 的成员
         */
        if (roleRank(target.role as MembershipRoleName) >= roleRank(actorRole)) {
          throw new AppError(
            'FORBIDDEN',
            `无权修改「${target.role}」角色的成员。只能管理权限低于自己的成员。`,
            403,
            { targetRole: target.role, actorRole },
          );
        }

        /**
         * 目标角色也不能高于自己（防止把 MEMBER 直接提成 OWNER）。
         * 已有 role === 'OWNER' 的检查覆盖了这条，这里保留一层兜底。
         */
        if (roleRank(role) > roleRank(actorRole)) {
          throw new AppError('FORBIDDEN', '不能授予高于自己的角色', 403);
        }

        // 约束 1：不能降级最后一个 OWNER
        //
        // ⚠️ 这里必须加行锁，否则有 TOCTOU 竞态：
        //    两个并发请求都读到 activeOwners=2，各自认为「降级一个还剩 1 个」，
        //    于是都放行 → 最终 0 个 OWNER → 租户永久失去管理能力，且**无法自救**
        //    （没有人能再授权别人）。
        //
        //    SELECT ... FOR UPDATE 锁住该租户的所有 OWNER 行，
        //    让并发的降级请求串行化。
        if (target.role === 'OWNER' && role !== 'OWNER') {
          const lockedOwners = await tx.$queryRaw<Array<{ user_id: string }>>`
            SELECT user_id FROM memberships
            WHERE tenant_id = ${tenantId} AND role = 'OWNER' AND status = 'ACTIVE'
            FOR UPDATE
          `;
          if (lockedOwners.length <= 1) {
            throw new AppError(
              'LAST_OWNER',
              '这是租户的唯一所有者，不能降级。请先指定另一位所有者。',
              409,
            );
          }
        }

        const updated = await tx.membership.update({
          where: { id: target.id },
          data: { role },
          select: {
            userId: true,
            role: true,
            status: true,
            createdAt: true,
            user: { select: { email: true, name: true, lastLoginAt: true } },
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            ...(actorUserId ? { actorUserId } : {}),
            action: AUDIT_ACTIONS.MEMBER_ROLE_CHANGED,
            resourceType: 'membership',
            resourceId: updated.userId,
            before: { role: target.role } as never,
            after: { role: updated.role } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        return {
          userId: updated.userId,
          email: updated.user.email,
          name: updated.user.name,
          role: updated.role,
          status: updated.status,
          joinedAt: updated.createdAt.toISOString(),
          lastLoginAt: updated.user.lastLoginAt?.toISOString() ?? null,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 移除成员
  // -------------------------------------------------------------------------
  router.delete(
    '/members/:userId',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['members'],
        summary: '移除成员',
        description: '**不能移除自己**，**不能移除最后一个 OWNER**。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ userId: z.string().min(1) }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);
      const actorUserId = request.auth?.userId;
      /**
       * ⚠️ **必须读 actorRole（P1-1）。**
       *
       * 早期这个 handler 完全不读 request.tenantRole —— 任何能通过
       * `requireRole('OWNER','ADMIN')` 的人都能移除 OWNER，
       * 只要不是最后一个。ADMIN 因此可以把租户的所有者踢走。
       */
      const actorRole = request.tenantRole ?? 'MEMBER';
      const { userId } = request.params;

      if (userId === actorUserId) {
        throw new AppError(
          'CANNOT_REMOVE_SELF',
          '不能移除自己。如要退出工作区，请使用「退出」功能。',
          400,
        );
      }

      await withTenant(tenantId, async (tx) => {
        const target = await tx.membership.findFirst({
          where: { tenantId, userId },
          select: { id: true, role: true },
        });
        if (!target) throw new NotFoundError('成员不存在');

        /**
         * 纵向越权防护：只能移除权限低于自己的成员。
         *
         * 规则与 PATCH 一致：ADMIN 不能移除 OWNER，也不能移除同级 ADMIN。
         * 否则低权限者可以通过"移除 + 重新邀请"完成权限洗牌。
         */
        if (roleRank(target.role as MembershipRoleName) >= roleRank(actorRole)) {
          throw new AppError(
            'FORBIDDEN',
            `无权移除「${target.role}」角色的成员。只能管理权限低于自己的成员。`,
            403,
            { targetRole: target.role, actorRole },
          );
        }

        if (target.role === 'OWNER') {
          // 同样需要行锁：并发移除两个 OWNER 会导致 0 个 OWNER
          const lockedOwners = await tx.$queryRaw<Array<{ user_id: string }>>`
            SELECT user_id FROM memberships
            WHERE tenant_id = ${tenantId} AND role = 'OWNER' AND status = 'ACTIVE'
            FOR UPDATE
          `;
          if (lockedOwners.length <= 1) {
            throw new AppError(
              'LAST_OWNER',
              '这是租户的唯一所有者，不能移除。请先指定另一位所有者。',
              409,
            );
          }
        }

        await tx.membership.delete({ where: { id: target.id } });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            ...(actorUserId ? { actorUserId } : {}),
            action: AUDIT_ACTIONS.MEMBER_REMOVED,
            resourceType: 'membership',
            resourceId: userId,
            before: { role: target.role } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });
      });

      return reply.status(204).send(null);
    },
  );

  // -------------------------------------------------------------------------
  // 待处理邀请列表
  // -------------------------------------------------------------------------
  router.get(
    '/members/invitations',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['members'],
        summary: '待处理邀请',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                email: z.string(),
                role: roleSchema,
                expiresAt: z.string().datetime(),
                expired: z.boolean(),
                invitedByEmail: z.string().nullable(),
                createdAt: z.string().datetime(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);

      return withTenant(tenantId, async (tx) => {
        const rows = await tx.invitation.findMany({
          where: { tenantId, acceptedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: {
            id: true,
            email: true,
            role: true,
            expiresAt: true,
            createdAt: true,
            invitedBy: { select: { email: true } },
          },
        });

        const now = Date.now();
        return {
          items: rows.map((row) => ({
            id: row.id,
            email: row.email,
            role: row.role,
            expiresAt: row.expiresAt.toISOString(),
            expired: row.expiresAt.getTime() <= now,
            invitedByEmail: row.invitedBy?.email ?? null,
            createdAt: row.createdAt.toISOString(),
          })),
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 撤销邀请
  // -------------------------------------------------------------------------
  router.delete(
    '/members/invitations/:invitationId',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['members'],
        summary: '撤销邀请',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ invitationId: z.string().min(1) }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);

      await withTenant(tenantId, async (tx) => {
        const found = await tx.invitation.findFirst({
          where: { id: request.params.invitationId, tenantId },
          select: { id: true },
        });
        if (!found) throw new NotFoundError('邀请不存在');
        await tx.invitation.delete({ where: { id: found.id } });
      });

      return reply.status(204).send(null);
    },
  );
};

export { recordAudit };
