import { prisma } from '@orbit/db';
import { API_HOST, env } from './lib/env.js';
import { logger } from './lib/logger.js';
import { closeQueues } from './lib/queue.js';
import { closeRedis } from './lib/redis.js';
import { ensureStorageReady } from './lib/storage.js';
import { buildServer } from './server.js';

/**
 * 进程入口。
 *
 * 启动顺序有讲究：先校验并构造对象存储驱动（配置错误立刻抛，不先建立 Fastify/Redis 连接），
 * 再 buildServer 与 listen，最后才注册关闭钩子——顺序反了可能出现「还没起来就收到 SIGTERM」的竞态。
 */

async function main(): Promise<void> {
  // 存储驱动在 buildServer/listen 之前构造：配置错误（驱动名拼错 / 生产缺 S3 配置 /
  // 生产 local 未声明共享卷）在建立外部连接前就让进程退出
  const storage = await ensureStorageReady();
  logger.info({ storage: storage.constructor.name }, '对象存储就绪');

  const app = await buildServer();

  await app.listen({ port: env.API_PORT, host: API_HOST });
  logger.info({ port: env.API_PORT, host: API_HOST, env: env.NODE_ENV }, 'orbit api listening');

  let shuttingDown = false;

  /**
   * 关闭总超时。
   *
   * 为什么必须有：容器编排（K8s terminationGracePeriodSeconds / Docker stop -t）
   * 只等固定时间，超时就 SIGKILL。如果 app.close() 因为在途请求卡住而挂起，
   * 进程会被强杀——正在处理的请求被硬中断，客户端看到连接重置。
   *
   * 取值：比常见编排的默认宽限（30s）略小，留出 reaper 处理时间。
   */
  const SHUTDOWN_TIMEOUT_MS = 25_000;

  const shutdown = async (signal: string): Promise<void> => {
    // 防止连续两次 Ctrl+C 触发并发关闭
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal, timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'shutting down');

    // 超时看门狗：无论卡在哪一步，到点强制退出。
    // 用 unref 避免它自己阻止进程退出。
    const watchdog = setTimeout(() => {
      logger.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    watchdog.unref();

    try {
      // 1. 先停止接新请求，并等待在途请求完成（Fastify 默认 10s 内部超时）
      await app.close();
      // 2. 再断开依赖连接
      await closeQueues();
      await closeRedis();
      await prisma.$disconnect();
      clearTimeout(watchdog);
      logger.info('shutdown complete');
      process.exit(0);
    } catch (error) {
      clearTimeout(watchdog);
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
