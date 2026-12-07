import { WEBHOOK_EVENTS } from '@orbit/config';
import { encryptSecret, generateWebhookSecret } from '@orbit/crypto';
import { type TenantTx, withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AUDIT_ACTIONS } from '../../lib/audit.js';
import { isProduction } from '../../lib/env.js';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { authenticate, isApiKeyRequest } from '../../middleware/auth.js';
import { requireRole, resolveTenant } from '../../middleware/tenant.js';

/**
 * Webhook 端点管理。
 *
 * 安全设计：
 *   1. **签名密钥只在创建时返回一次**（与 API Key 同理）。
 *      数据库存的是 AES-256-GCM 密文（worker 投递时要解密后签名）。
 *   2. URL 必须 https（除 localhost 开发）：签名与内容在明文 HTTP 上传输
 *      等于把数据白送。
 *   3. API Key 不能管理 Webhook：否则泄露的密钥可以把自己需要的事件
 *      转发到攻击者服务器（数据外泄）。
 */

const createInputSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  url: z.string().url('必须是合法 URL'),
  /** 订阅的事件；留空表示订阅全部 */
  events: z.array(z.enum(WEBHOOK_EVENTS)).max(20).default([]),
});

const endpointSchema = z.object({
  id: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  isActive: z.boolean(),
  createdAt: z.string().datetime(),
});

const createResponseSchema = z.object({
  endpoint: endpointSchema,
  /** **只在此刻出现一次**的签名密钥，用于接收方验签 */
  secret: z.string(),
});

const idParamSchema = z.object({ endpointId: z.string().min(1) });

/**
 * URL 安全校验。
 *
 * 保存前校验 URL 格式。Worker 在投递时校验实际连接地址。
 */
function assertSafeUrl(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('VALIDATION_FAILED', 'URL 格式非法', 422);
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError('VALIDATION_FAILED', `不支持的协议：${url.protocol}，请用 https`, 422);
  }
  if (url.username || url.password) {
    throw new AppError('VALIDATION_FAILED', 'Webhook URL 不能包含用户名或密码', 422);
  }

  const host = url.hostname.toLowerCase();
  const isLocal =
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (isProduction && isLocal) {
    throw new AppError('VALIDATION_FAILED', '生产 Webhook 必须使用公开 HTTPS 地址', 422);
  }

  if (url.protocol === 'http:' && (isProduction || !isLocal)) {
    throw new AppError(
      'VALIDATION_FAILED',
      'Webhook 必须使用 https（http 仅允许 localhost 用于开发）',
      422,
    );
  }

  // 元数据服务：云环境中访问它可以拿到实例凭证
  if (host === '169.254.169.254' || host.endsWith('.internal')) {
    throw new AppError('VALIDATION_FAILED', '不允许的 Webhook 地址', 422);
  }
}

export const webhookRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  const denyApiKeyManager = async (
    request: Parameters<typeof isApiKeyRequest>[0],
  ): Promise<void> => {
    if (isApiKeyRequest(request)) {
      throw new AppError('FORBIDDEN', 'API Key 不能管理 Webhook，请用浏览器登录后操作', 403);
    }
  };

  // -------------------------------------------------------------------------
  // 列表
  // -------------------------------------------------------------------------
  router.get(
    '/webhooks',
    {
      preHandler: [authenticate, denyApiKeyManager, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['webhooks'],
        summary: 'Webhook 端点列表',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: { 200: z.object({ items: z.array(endpointSchema) }) },
      },
    },
    async (request) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      const items = await withTenant(tenantId, async (tx) =>
        tx.webhookEndpoint.findMany({
          where: { tenantId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, url: true, events: true, isActive: true, createdAt: true },
        }),
      );

      return {
        items: items.map((item) => ({
          id: item.id,
          url: item.url,
          events: item.events,
          isActive: item.isActive,
          createdAt: item.createdAt.toISOString(),
        })),
      };
    },
  );

  // -------------------------------------------------------------------------
  // 创建
  // -------------------------------------------------------------------------
  router.post(
    '/webhooks',
    {
      preHandler: [authenticate, denyApiKeyManager, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['webhooks'],
        summary: '创建 Webhook',
        description:
          '返回值里的 `secret` 是**唯一的明文副本**，用于接收方验签（HMAC-SHA256）。\n\n' +
          // biome-ignore lint/suspicious/noTemplateCurlyInString: 这是写给接收方看的文档文本，`${t}.${rawBody}` 是字面量，不应插值。
          '签名格式：`X-Orbit-Signature: t=<unix秒>,v1=<hex>`，待签串为 `${t}.${rawBody}`。\n' +
          '接收方应校验时间戳与当前时间相差不超过 5 分钟，防重放。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: createInputSchema,
        response: { 201: createResponseSchema },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      assertSafeUrl(request.body.url);

      const secret = generateWebhookSecret();
      const secretCipher = encryptSecret(secret, { tenantId, purpose: 'webhook-secret' });

      const created = await withTenant(tenantId, async (tx) => {
        // 同一租户同一 URL 不允许重复（否则会重复投递）
        const duplicate = await tx.webhookEndpoint.findFirst({
          where: { tenantId, url: request.body.url },
          select: { id: true },
        });
        if (duplicate) {
          throw new AppError('CONFLICT', '该 URL 已配置过 Webhook', 409);
        }

        const endpoint = await tx.webhookEndpoint.create({
          data: {
            tenantId,
            url: request.body.url,
            events: request.body.events,
            secretCipher,
          },
          select: { id: true, url: true, events: true, isActive: true, createdAt: true },
        });

        // 审计：记 url 与事件，**绝不记 secretCipher**
        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            ...(request.auth?.userId ? { actorUserId: request.auth.userId } : {}),
            action: AUDIT_ACTIONS.WEBHOOK_CREATED,
            resourceType: 'webhook_endpoint',
            resourceId: endpoint.id,
            after: { url: endpoint.url, events: endpoint.events } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        return endpoint;
      });

      return reply.status(201).send({
        endpoint: {
          id: created.id,
          url: created.url,
          events: created.events,
          isActive: created.isActive,
          createdAt: created.createdAt.toISOString(),
        },
        secret,
      });
    },
  );

  // -------------------------------------------------------------------------
  // 启用/停用
  // -------------------------------------------------------------------------
  router.patch(
    '/webhooks/:endpointId',
    {
      preHandler: [authenticate, denyApiKeyManager, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['webhooks'],
        summary: '启用/停用 Webhook',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: idParamSchema,
        body: z.object({ isActive: z.boolean() }),
        response: { 200: endpointSchema },
      },
    },
    async (request) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      const updated = await withTenant(tenantId, async (tx) => {
        const found = await tx.webhookEndpoint.findFirst({
          where: { id: request.params.endpointId, tenantId },
          select: { id: true },
        });
        if (!found) throw new NotFoundError('Webhook 不存在');

        const endpoint = await tx.webhookEndpoint.update({
          where: { id: found.id },
          data: { isActive: request.body.isActive },
          select: { id: true, url: true, events: true, isActive: true, createdAt: true },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            ...(request.auth?.userId ? { actorUserId: request.auth.userId } : {}),
            action: AUDIT_ACTIONS.WEBHOOK_UPDATED,
            resourceType: 'webhook_endpoint',
            resourceId: endpoint.id,
            after: { isActive: endpoint.isActive } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        return endpoint;
      });

      return {
        id: updated.id,
        url: updated.url,
        events: updated.events,
        isActive: updated.isActive,
        createdAt: updated.createdAt.toISOString(),
      };
    },
  );

  // -------------------------------------------------------------------------
  // 删除
  // -------------------------------------------------------------------------
  router.delete(
    '/webhooks/:endpointId',
    {
      preHandler: [authenticate, denyApiKeyManager, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['webhooks'],
        summary: '删除 Webhook',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: idParamSchema,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) throw new AppError('TENANT_REQUIRED', '缺少租户上下文', 400);

      await withTenant(tenantId, async (tx: TenantTx) => {
        const found = await tx.webhookEndpoint.findFirst({
          where: { id: request.params.endpointId, tenantId },
          select: { id: true },
        });
        if (!found) throw new NotFoundError('Webhook 不存在');
        await tx.webhookEndpoint.delete({ where: { id: found.id } });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            ...(request.auth?.userId ? { actorUserId: request.auth.userId } : {}),
            action: AUDIT_ACTIONS.WEBHOOK_DELETED,
            resourceType: 'webhook_endpoint',
            resourceId: found.id,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });
      });

      return reply.status(204).send(null);
    },
  );
};
