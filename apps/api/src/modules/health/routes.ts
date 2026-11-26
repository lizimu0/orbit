import { prisma } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { pingRedis } from '../../lib/redis.js';
import { logger } from '../../lib/logger.js';

/**
 * 健康检查。
 *
 * 两个端点语义必须分清，否则 K8s 探针会做错事：
 *
 * - `/healthz`（liveness）：**只回答「进程还活着吗」**。
 *   绝不检查数据库/Redis：依赖抖动时如果 liveness 失败，K8s 会不断重启实例，
 *   把「下游故障」放大成「全站雪崩」。永远返回 200，除非事件循环卡死。
 *
 * - `/readyz`（readiness）：回答「现在能接流量吗」。
 *   检查 DB 与 Redis，任一失败返回 503，让流量切到健康实例；
 *   但**不重启**进程。依赖恢复后自动重新就绪。
 */

const healthResponse = z.object({
  status: z.literal('ok'),
  uptimeSeconds: z.number(),
  version: z.string(),
});

const readyResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  checks: z.object({
    database: z.enum(['ok', 'fail']),
    redis: z.enum(['ok', 'fail']),
  }),
  latencyMs: z.number(),
});

export const healthRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/healthz',
    {
      schema: {
        tags: ['health'],
        summary: '存活探针',
        description: '进程存活即返回 200，不检查任何外部依赖。',
        response: { 200: healthResponse },
      },
    },
    async () => ({
      status: 'ok' as const,
      uptimeSeconds: Math.floor(process.uptime()),
      version: process.env.npm_package_version ?? '0.1.0',
    }),
  );

  app.get(
    '/readyz',
    {
      schema: {
        tags: ['health'],
        summary: '就绪探针',
        description: '检查数据库与 Redis 连通性；任一失败返回 503。',
        response: { 200: readyResponse, 503: readyResponse },
      },
    },
    async (_request, reply) => {
      const startedAt = Date.now();

      const [database, redis] = await Promise.all([
        prisma
          .$queryRaw`SELECT 1`
          .then(() => true)
          .catch((error: unknown) => {
            logger.warn({ err: error }, 'readyz: 数据库不可用');
            return false;
          }),
        pingRedis(2_000),
      ]);

      const ok = database && redis;
      const body = {
        status: ok ? ('ok' as const) : ('degraded' as const),
        checks: {
          database: database ? ('ok' as const) : ('fail' as const),
          redis: redis ? ('ok' as const) : ('fail' as const),
        },
        latencyMs: Date.now() - startedAt,
      };

      return reply.status(ok ? 200 : 503).send(body);
    },
  );
};