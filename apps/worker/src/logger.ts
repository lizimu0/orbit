import { getEnv } from '@orbit/config';
import pino from 'pino';

const env = getEnv();

/**
 * Worker 进程日志。
 *
 * 与 API 的 logger 分开定义（避免 app 之间互相依赖），但字段约定保持一致：
 * 每条日志都带 `service` / `env` / 有则带 `jobId` / `tenantId`。
 */
export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'orbit-worker', env: env.NODE_ENV },
  redact: {
    paths: ['password', 'token', 'accessToken', 'refreshToken', 'secret', 'secretCipher'],
    censor: '[REDACTED]',
  },
  transport:
    env.NODE_ENV === 'development'
      ? {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'SYS:HH:MM:ss.l',
            ignore: 'pid,hostname,service,env',
          },
        }
      : undefined,
});
