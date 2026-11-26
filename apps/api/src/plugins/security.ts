import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import { HEADERS } from '@orbit/config';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { allowedOrigins, env, isDevelopment } from '../lib/env.js';

/**
 * 安全相关的横切插件：helmet + cors + rate-limit + cookie。
 *
 * 放在一个插件里是因为它们互相有耦合：
 * - CORS 必须允许 credentials（认证靠 httpOnly cookie）；
 * - rate-limit 的 keyGenerator 在登录态下应该按 userId 限流，而不是按 IP（NAT 后面会误伤）。
 */
const securityPlugin: FastifyPluginAsync = async (fastify) => {
  // ---------------------------------------------------------------------------
  // helmet：默认开全套；只有 /docs 的 swagger-ui 需要放宽 CSP（内联脚本/样式）
  // ---------------------------------------------------------------------------
  await fastify.register(fastifyHelmet, {
    contentSecurityPolicy: isDevelopment
      ? false
      : {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", 'data:'],
            connectSrc: ["'self'"],
            objectSrc: ["'none'"],
            frameAncestors: ["'none'"],
          },
        },
    // API 不渲染 HTML，但 swagger-ui 需要这两项
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-site' },
  });

  // ---------------------------------------------------------------------------
  // cookie：认证令牌走 httpOnly cookie，必须签名/解析能力
  // ---------------------------------------------------------------------------
  await fastify.register(fastifyCookie, {
    // 仅用于非 JWT 的辅助 cookie（如 orbit_tid）；JWT 自身已签名，不重复签
    hook: 'onRequest',
  });

  // ---------------------------------------------------------------------------
  // CORS：白名单来源 + 允许携带凭证
  // ---------------------------------------------------------------------------
  const origins = allowedOrigins();
  await fastify.register(fastifyCors, {
    origin: (origin, callback) => {
      // 无 Origin 头：同源请求 / curl / 服务端调用，放行
      if (!origin) {
        callback(null, true);
        return;
      }
      callback(null, origins.includes(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'content-type',
      'authorization',
      HEADERS.TENANT_ID,
      HEADERS.REQUEST_ID,
      HEADERS.IDEMPOTENCY_KEY,
    ],
    exposedHeaders: [HEADERS.REQUEST_ID],
    maxAge: 86_400,
  });

  // ---------------------------------------------------------------------------
  // 限流：全局按 IP，登录态按 userId（在 keyGenerator 里区分）
  // ---------------------------------------------------------------------------
  await fastify.register(fastifyRateLimit, {
    global: true,
    max: env.RATE_LIMIT_GLOBAL_PER_MIN,
    timeWindow: '1 minute',
    // 标准限流响应头，方便前端做退避
    hook: 'onRequest',
    keyGenerator: (request) => {
      const userId = request.auth?.userId;
      if (userId) return `user:${userId}`;
      return `ip:${request.ip}`;
    },
    // 健康检查不能被限流，否则探针会把实例打挂
    allowList: (request) => request.url === '/healthz' || request.url === '/readyz',
    // TODO(M4): 多实例部署时换成 Redis store（@fastify/rate-limit 的 redis 选项），
    //           否则每个实例各算各的配额。
  });

  fastify.log.debug(
    { origins, globalPerMin: env.RATE_LIMIT_GLOBAL_PER_MIN },
    'security 插件已注册',
  );
};

export default fp(securityPlugin, {
  name: 'security',
  fastify: '5.x',
});
