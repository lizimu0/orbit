import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import { isDevelopment } from '../lib/env.js';

/**
 * OpenAPI 文档。
 *
 * 路由 schema 全部是 zod，`jsonSchemaTransform` 负责把 zod 转成 JSON Schema。
 *
 * 暴露策略：
 * - `/openapi.json`：**所有环境都暴露**。SDK 生成、网关导入、契约测试都依赖它；
 *   它只描述接口形状，不含任何数据。加缓存头减少重复生成。
 * - `/docs`（swagger-ui）：只在 dev/test 挂载，避免把可视化接口面开到公网。
 *
 * ⚠️ 实现细节：`fastify.swagger()` 是**惰性生成**的，第一次调用后结果会被缓存。
 * 因此不能在注册阶段就调用——那时业务路由还没挂完，会生成一份残缺的 spec。
 * 正确做法是注册一个 handler，在**请求时**才调用（此时服务已启动、路由已齐）。
 */
const openapiPlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Orbit API',
        description:
          'Orbit — AI 原生 SaaS 平台 API。所有业务接口前缀 `/v1`；租户隔离通过 `X-Tenant-Id` 头或 JWT 的 `tid` 声明确定。',
        version: '0.1.0',
      },
      servers: [{ url: '/', description: '当前实例' }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          cookieAuth: { type: 'apiKey', in: 'cookie', name: 'orbit_at' },
        },
      },
      tags: [
        { name: 'health', description: '健康检查（无版本前缀）' },
        { name: 'auth', description: '认证与会话' },
        { name: 'tenants', description: '租户与成员' },
        { name: 'projects', description: '项目' },
      ],
    },
    transform: jsonSchemaTransform,
  });

  // 契约端点：始终暴露。放在 fastify-plugin 内部，因此作用于根实例（不带 /v1 前缀）。
  fastify.get(
    '/openapi.json',
    {
      schema: { hide: true }, // 不在 spec 里暴露自己
      // 文档是确定性的，客户端与 CDN 都可缓存 5 分钟
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (_request, reply) => {
      const spec = fastify.swagger();
      return reply
        .header('cache-control', 'public, max-age=300')
        .type('application/json')
        .send(spec);
    },
  );

  if (isDevelopment) {
    await fastify.register(fastifySwaggerUi, {
      routePrefix: '/docs',
      uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true },
      staticCSP: false,
    });
  }
};

export default fp(openapiPlugin, {
  name: 'openapi',
  fastify: '5.x',
  // 必须在所有业务路由之后才能生成完整 spec，所以不能提前 ready
  dependencies: [],
});
