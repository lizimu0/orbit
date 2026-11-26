import pino from 'pino';
import { env, isDevelopment } from './env.js';

/**
 * 进程级 logger。
 *
 * - 日志里绝不出现明文 token / cookie / 密码：靠 pino 的 redact 兜底，
 *   业务代码里也不要把这些值放进 log 的 payload。
 * - 开发期用 pino-pretty 提升可读性，生产环境输出 JSON 交给采集端。
 */
export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'orbit-api', env: env.NODE_ENV },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      'password',
      'passwordHash',
      'token',
      'accessToken',
      'refreshToken',
      'tokenHash',
    ],
    censor: '[REDACTED]',
  },
  transport: isDevelopment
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
