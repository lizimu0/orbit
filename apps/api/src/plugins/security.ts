import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import { HEADERS } from '@orbit/config';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { allowedOrigins, env, isDevelopment } from '../lib/env.js';
import { getRateLimitRedis } from '../lib/rate-limit-redis.js';
import { RedisRateLimitStore } from '../lib/rate-limit-store.js';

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
  // 限流：全局按 IP
  //
  // ⚠️ **这里只能按 IP 限流，不能按 userId。**
  //
  //   钩子是 `onRequest`，早于 preHandler 里的 `authenticate` ——
  //   此刻 `request.auth` 恒为 undefined，`request.auth?.userId` 永远是假值。
  //   早期写的那段 `if (userId) return 'user:' + userId` 是**死代码**，
  //   从未生效过（看起来支持按用户限流，实际完全没用）。
  //
  //   按用户限流必须在鉴权之后：需要的路由用 `requireScope`/`authenticate`
  //   之后再加一个路由级 `config.rateLimit.keyGenerator: user:<id>`。
  //
  // **多实例部署的关键**：计数器必须共享，否则 N 个实例各算各的配额，
  // 实际限流放宽 N 倍。生产用 Redis store；开发/测试用内存（无需依赖）。
  // ---------------------------------------------------------------------------
  const rateLimitStore = createRateLimitStore(fastify);

  await fastify.register(fastifyRateLimit, {
    global: true,
    max: env.RATE_LIMIT_GLOBAL_PER_MIN,
    timeWindow: '1 minute',
    // 标准限流响应头，方便前端做退避
    hook: 'onRequest',
    /**
     * keyGenerator 只看 IP。
     *
     * `request.ip` 的可信度取决于 trustProxy 配置（见 server.ts 的说明）：
     * 无条件 `trustProxy: true` 时客户端可伪造 X-Forwarded-For 绕过限流，
     * 所以那里改成了按可信代理跳数配置。
     */
    keyGenerator: (request) => `ip:${request.ip}`,
    // 健康检查不能被限流，否则探针会把实例打挂
    allowList: (request) => request.url === '/healthz' || request.url === '/readyz',
    ...(rateLimitStore ? { store: rateLimitStore } : {}),
  });

  fastify.log.info(
    {
      origins,
      globalPerMin: env.RATE_LIMIT_GLOBAL_PER_MIN,
      store: rateLimitStore ? 'redis' : 'memory',
    },
    'security 插件已注册',
  );
};

/**
 * 创建限流存储。
 *
 * 生产必须用 Redis：内存 store 在多实例下会失效（各算各的）。
 * 开发/测试用内存，避免为了跑一次本地服务还得起 Redis。
 */
function createRateLimitStore(fastify: FastifyInstance): typeof RedisRateLimitStore | null {
  if (env.NODE_ENV !== 'production') return null;

  // 生产必须用 Redis。这里配好依赖后返回**构造器**——
  // @fastify/rate-limit 会用 `new Store(options)` 创建实例，传实例会类型不匹配。
  RedisRateLimitStore.configure({
    redis: getRateLimitRedis(),
    prefix: 'orbit:rl:',
    onDegrade: (message, error) => {
      if (error) {
        fastify.log.error({ err: error instanceof Error ? error.message : String(error) }, message);
      } else {
        fastify.log.info(message);
      }
    },
  });

  return RedisRateLimitStore;
}

export default fp(securityPlugin, {
  name: 'security',
  fastify: '5.x',
});
