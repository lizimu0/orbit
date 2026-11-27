import { apiKeyScopeSchema } from '@orbit/contracts';
import { generateApiKey } from '@orbit/crypto';
import { withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AUDIT_ACTIONS } from '../../lib/audit.js';
import { AppError, ForbiddenError, NotFoundError } from '../../lib/errors.js';
import { authenticate, isApiKeyRequest } from '../../middleware/auth.js';
import { requireRole, resolveTenant } from '../../middleware/tenant.js';

/**
 * API Key 管理。
 *
 * 关键约束：**明文只在创建时返回一次**。
 *   数据库只存 SHA-256 哈希，之后无法再取出明文——
 *   这是有意的：即使数据库泄露，攻击者也无法用它调用接口。
 *   客户端必须自己保存，丢失只能吊销重建。
 *
 * 权限：只有 ADMIN/OWNER 能创建与吊销（密钥代表整个租户）。
 *
 * ⚠️ API Key 不能管理 API Key：
 *   如果允许，一个泄露的密钥就能给自己续命、给别人发新密钥。
 *   所以管理接口一律拒绝 API Key 请求（必须由人用浏览器登录操作）。
 */

const createInputSchema = z.object({
  name: z.string().min(1, '请给密钥一个名字').max(80),
  /** 可选：把密钥限定到某个项目（不能跨项目访问） */
  projectId: z.string().min(1).optional(),
  /**
   * 权限范围。留空表示使用默认集合。
   * 只允许白名单内的值，避免授出未定义的权限。
   */
  // 从 @orbit/contracts 取枚举：与前端、鉴权中间件同源，避免三处漂移
  scopes: z.array(apiKeyScopeSchema).max(10).default([]),
  /** 有效期（天）。留空表示永不过期。 */
  expiresInDays: z.number().int().min(1).max(3650).optional(),
});

const apiKeySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  projectId: z.string().nullable(),
  scopes: z.array(z.string()),
  status: z.enum(['ACTIVE', 'REVOKED']),
  lastUsedAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

const createResponseSchema = z.object({
  /** **只在此刻出现一次的明文密钥** */
  token: z.string(),
  key: apiKeySummarySchema,
});

const keyParamSchema = z.object({ keyId: z.string().min(1) });

/**
 * 拒绝用 API Key 管理 API Key。
 *
 * 理由：允许的话，一个泄露的密钥就能「自我提权」——
 * 创建新密钥、吊销安全团队的密钥、给自己续期。
 * 密钥管理必须由人在浏览器会话里完成。
 */
const denyApiKeyManager = async (request: Parameters<typeof isApiKeyRequest>[0]): Promise<void> => {
  if (isApiKeyRequest(request)) {
    throw new ForbiddenError('API Key 不能用于管理 API Key，请用浏览器登录后操作', {
      reason: 'api_key_cannot_manage_keys',
    });
  }
};

export const apiKeyRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // -------------------------------------------------------------------------
  // 列表（不返回明文，只返回可识别的前缀）
  // -------------------------------------------------------------------------
  router.get(
    '/api-keys',
    {
      preHandler: [authenticate, denyApiKeyManager, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['api-keys'],
        summary: 'API Key 列表',
        description: '只返回前缀（如 orb_sk_9f2c…），明文仅创建时可见一次。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: { 200: z.object({ items: z.array(apiKeySummarySchema) }) },
      },
    },
    async (request) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      const items = await withTenant(tenantId, async (tx) =>
        tx.apiKey.findMany({
          where: { tenantId },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            name: true,
            prefix: true,
            projectId: true,
            scopes: true,
            status: true,
            lastUsedAt: true,
            expiresAt: true,
            createdAt: true,
          },
        }),
      );

      return {
        items: items.map((item) => ({
          id: item.id,
          name: item.name,
          prefix: item.prefix,
          projectId: item.projectId,
          scopes: item.scopes,
          status: item.status as 'ACTIVE' | 'REVOKED',
          lastUsedAt: item.lastUsedAt?.toISOString() ?? null,
          expiresAt: item.expiresAt?.toISOString() ?? null,
          createdAt: item.createdAt.toISOString(),
        })),
      };
    },
  );

  // -------------------------------------------------------------------------
  // 创建
  // -------------------------------------------------------------------------
  router.post(
    '/api-keys',
    {
      preHandler: [authenticate, denyApiKeyManager, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['api-keys'],
        summary: '创建 API Key',
        description:
          '返回值里的 `token` 是**唯一的明文副本**，之后无法再取回。\n\n' +
          '请立即保存到安全位置（环境变量 / 密钥管理系统）。丢失只能吊销后重建。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: createInputSchema,
        response: { 201: createResponseSchema },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      const input = request.body;
      const { token, hash, prefix } = generateApiKey();

      const expiresAt =
        input.expiresInDays !== undefined
          ? new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000)
          : null;

      const created = await withTenant(tenantId, async (tx) => {
        // 项目必须属于当前租户
        if (input.projectId) {
          const project = await tx.project.findFirst({
            where: { id: input.projectId, tenantId },
            select: { id: true },
          });
          if (!project) throw new NotFoundError('项目不存在');
        }

        const createdKey = await tx.apiKey.create({
          data: {
            tenantId,
            ...(input.projectId ? { projectId: input.projectId } : {}),
            name: input.name,
            prefix,
            keyHash: hash,
            scopes: input.scopes,
            ...(expiresAt ? { expiresAt } : {}),
          },
          select: {
            id: true,
            name: true,
            prefix: true,
            projectId: true,
            scopes: true,
            status: true,
            createdAt: true,
          },
        });

        // 审计与业务**同一事务**：创建成功就必须有审计记录。
        // 记录的是 prefix（可识别）而非 token/hash（敏感值）。
        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            ...(request.auth?.userId ? { actorUserId: request.auth.userId } : {}),
            action: AUDIT_ACTIONS.API_KEY_CREATED,
            resourceType: 'api_key',
            resourceId: createdKey.id,
            after: {
              name: createdKey.name,
              prefix: createdKey.prefix,
              scopes: createdKey.scopes,
              ...(createdKey.projectId ? { projectId: createdKey.projectId } : {}),
            } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        return createdKey;
      });

      return reply.status(201).send({
        token,
        key: {
          id: created.id,
          name: created.name,
          prefix: created.prefix,
          projectId: created.projectId,
          scopes: created.scopes,
          status: created.status as 'ACTIVE' | 'REVOKED',
          lastUsedAt: null,
          expiresAt: expiresAt?.toISOString() ?? null,
          createdAt: created.createdAt.toISOString(),
        },
      });
    },
  );

  // -------------------------------------------------------------------------
  // 吊销
  // -------------------------------------------------------------------------
  router.delete(
    '/api-keys/:keyId',
    {
      preHandler: [authenticate, denyApiKeyManager, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['api-keys'],
        summary: '吊销 API Key',
        description: '吊销立即生效（鉴权时检查 status）。记录保留以维持审计链。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: keyParamSchema,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      await withTenant(tenantId, async (tx) => {
        const found = await tx.apiKey.findFirst({
          where: { id: request.params.keyId, tenantId },
          select: { id: true },
        });
        if (!found) throw new NotFoundError('API Key 不存在');

        // 用软吊销而不是物理删除：审计需要保留「这个密钥何时存在过」
        await tx.apiKey.update({
          where: { id: found.id },
          data: { status: 'REVOKED', revokedAt: new Date() },
        });

        // 吊销是安全敏感操作，必须留痕（谁在何时吊销了哪把密钥）
        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            ...(request.auth?.userId ? { actorUserId: request.auth.userId } : {}),
            action: AUDIT_ACTIONS.API_KEY_REVOKED,
            resourceType: 'api_key',
            resourceId: found.id,
            before: { status: 'ACTIVE' } as never,
            after: { status: 'REVOKED' } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });
      });

      return reply.status(204).send(null);
    },
  );
};
