import { type Env, getEnv } from '@orbit/config';

/**
 * API 进程的环境变量。
 *
 * 校验本身在 @orbit/config 里（启动即失败：缺 DATABASE_URL / JWT 密钥直接抛错），
 * 这里只做一次取用 + 派生一些便利值，避免各处重复调 getEnv()。
 */
export const env: Env = getEnv();
export type { Env };

export const isProduction = env.NODE_ENV === 'production';
export const isDevelopment = env.NODE_ENV === 'development';

/** 监听地址：容器里必须 0.0.0.0，本地默认也用它（config 未收录 API_HOST，故直读 process.env） */
export const API_HOST = process.env.API_HOST ?? '0.0.0.0';

/**
 * 允许的跨域来源：APP_URL + 可选的 CORS_ORIGINS（逗号分隔）。
 * 注意 envSchema 里没有 CORS_ORIGINS 字段（zod 会剥掉未知键），所以直接读 process.env。
 */
export function allowedOrigins(): string[] {
  const extra = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return [env.APP_URL, ...extra];
}
