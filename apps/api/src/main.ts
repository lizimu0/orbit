import { prisma } from '@orbit/db';
import { API_HOST, env } from './lib/env.js';
import { logger } from './lib/logger.js';
import { closeQueues } from './lib/queue.js';
import { closeRedis } from './lib/redis.js';
import { buildServer } from './server.js';

/**
 * 进程入口。
 *
 * 启动顺序有讲究：先 buildServer（会做环境校验，配置错误立刻抛），
 * 再 listen，最后才注册关闭钩子——顺序反了可能出现「还没起来就收到 SIGTERM」的竞态。
 */

async function main(): Promise<void> {
  const app = await buildServer();

  await app.listen({ port: env.API_PORT, host: API_HOST });
  logger.info({ port: env.API_PORT, host: API_HOST, env: env.NODE_ENV }, 'orbit api listening');

  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    // 防止连续两次 Ctrl+C 触发并发关闭
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal }, 'shutting down');

    try {
      // 1. 先停止接新请求，并等待在途请求完成（Fastify 默认 10s 超时）
      await app.close();
      // 2. 再断开依赖连接
      await closeQueues();
      await closeRedis();
      await prisma.$disconnect();
      logger.info('shutdown complete');
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, 'shutdown failed');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // 未捕获异常：记录后退出，交给进程管理器重启。
  // 注意不要在这里「优雅恢复」——状态已不可信，继续服务风险更大。
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'uncaught exception, exiting');
    process.exit(1);
  });
}

main().catch((error: unknown) => {
  // 启动失败（端口占用、环境变量缺失、DB 连不上）必须打出明确原因
  logger.fatal({ err: error }, 'failed to start orbit api');
  process.exit(1);
});
