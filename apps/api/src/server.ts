import type { IncomingMessage, ServerResponse } from 'node:http';
import fastifyMultipart from '@fastify/multipart';
import { API_PREFIX, HEADERS } from '@orbit/config';
import Fastify, { type FastifyInstance, type RawServerDefault } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Logger } from 'pino';
import { env } from './lib/env.js';
import { logger } from './lib/logger.js';
import { adminRoutes } from './modules/admin/routes.js';
import { approvalRoutes } from './modules/agents/approval-routes.js';
import { agentRoutes } from './modules/agents/routes.js';
import { apiKeyRoutes } from './modules/api-keys/routes.js';
import { auditRoutes } from './modules/audit/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { billingRoutes } from './modules/billing/routes.js';
import { chatRoutes } from './modules/chat/routes.js';
import { documentRoutes } from './modules/documents/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { knowledgeBaseRoutes } from './modules/knowledge-bases/routes.js';
import { invitationRoutes } from './modules/members/invitation-routes.js';
import { memberRoutes } from './modules/members/routes.js';
import { projectRoutes } from './modules/projects/routes.js';
import { tenantRoutes } from './modules/tenants/routes.js';
import { usageRoutes } from './modules/usage/routes.js';
import { webhookRoutes } from './modules/webhooks/routes.js';
import errorHandlerPlugin from './plugins/error-handler.js';
import openapiPlugin from './plugins/openapi.js';
import requestContextPlugin from './plugins/request-context.js';
import securityPlugin from './plugins/security.js';

/**
 * 应用实例类型。
 *
 * 为什么要写这么长：Fastify 的泛型里包含「服务器 / 请求 / 响应 / 日志 / 类型提供器」五个参数，
 * 而 `loggerInstance: logger`（pino 实例）会把日志参数推断成 pino 的 `Logger` 而非
 * `FastifyBaseLogger`。这里如实标注成推断结果，才能让 main.ts 与测试拿到正确的实例类型。
 */
export type OrbitServer = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  Logger,
  ZodTypeProvider
>;

/**
 * 组装 Fastify 实例。
 *
 * 显式依赖注入而非 DI 容器：测试里 `buildServer()` 就能拿到一个完整实例，
 * 想替换某层时改 import 即可，不需要理解框架的容器机制。
 *
 * 插件注册顺序有意义：
 *   request-context（要最早，后续日志都要 requestId）
 *   → error-handler（兜住所有后续错误）
 *   → security（helmet/cors/cookie/限流）
 *   → openapi（要在路由注册前，才能收集 schema）
 *   → 业务路由
 */
export async function buildServer(): Promise<OrbitServer> {
  const app = Fastify({
    loggerInstance: logger,
    // 请求体上限：文档上传走 multipart 单独放行，其余 JSON 8MB 足够
    bodyLimit: 8 * 1024 * 1024,
    disableRequestLogging: true, // 由 request-context 插件统一记录
    /**
     * ⚠️ **不能无条件 `trustProxy: true`。**
     *
     * 开启后 Fastify 直接采信 X-Forwarded-For 的最后一跳作为 request.ip，
     * 客户端每次换个假 IP 就能绕过全部 IP 限流，并污染审计日志的 ip 字段。
     *
     * Fastify 的 trustProxy **不接受数字**（那是 Express 的语义），
     * 只接受 boolean / IP 或 CIDR 字符串 / 数组 / 谓词函数。
     * 这里用谓词函数实现「从右往左数 N 跳」的语义：
     * 前 N 个地址是可信代理，第 N+1 个才是真实客户端。
     *
     * TRUST_PROXY_HOPS 默认 0 = 不信任任何代理头（最安全）。
     * 设在 nginx / ALB 后面时设为实际层数（通常 1，CDN + nginx 则 2）。
     * 设少了只是取到代理自己的 IP（限流偏严），设多了才会被伪造。
     */
    ...(env.TRUST_PROXY_HOPS > 0
      ? {
          trustProxy: (_address: string, hop: number) => hop <= env.TRUST_PROXY_HOPS,
        }
      : {}),
    requestIdHeader: HEADERS.REQUEST_ID,
  }).withTypeProvider<ZodTypeProvider>();

  // zod 同时承担「运行时校验」与「TS 类型推导」
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(requestContextPlugin);
  await app.register(errorHandlerPlugin);
  await app.register(securityPlugin);
  await app.register(openapiPlugin);

  // 文档上传：单文件 50MB，单次最多 1 个文件（够用，且避免内存被撑爆）
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 50 * 1024 * 1024,
      files: 1,
      fields: 20,
      fieldSize: 64 * 1024,
    },
  });

  // 健康检查挂根路径：探针不应该被版本前缀影响
  await app.register(healthRoutes);

  // 业务路由统一 /v1
  await app.register(
    async (scope) => {
      await scope.register(authRoutes);
      await scope.register(tenantRoutes);
      await scope.register(projectRoutes);
      await scope.register(chatRoutes);
      await scope.register(apiKeyRoutes);
      await scope.register(webhookRoutes);
      await scope.register(usageRoutes);
      await scope.register(agentRoutes);
      await scope.register(approvalRoutes);
      await scope.register(billingRoutes);
      await scope.register(auditRoutes);
      await scope.register(adminRoutes);
      await scope.register(memberRoutes);
      await scope.register(invitationRoutes);
      await scope.register(knowledgeBaseRoutes);
      await scope.register(documentRoutes);
    },
    { prefix: API_PREFIX },
  );

  app.log.info({ appUrl: env.APP_URL }, 'server assembled');

  return app;
}
