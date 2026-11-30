/**
 * 环境变量校验。
 *
 * 原则：**启动即失败**。宁可进程起不来，也不要带着半截配置跑到线上，
 * 在半夜因为一个 undefined 的 API key 抛 500。
 *
 * 用法（在进程入口调用一次）：
 *   import { env } from '@orbit/config';
 *   server.listen({ port: env.API_PORT });
 */
import { z } from 'zod';

const nodeEnvSchema = z.enum(['development', 'test', 'production']);
const optionalUrl = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().url().optional(),
);

const booleanish = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');

export const envSchema = z.object({
  NODE_ENV: nodeEnvSchema.default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  APP_URL: z.string().url().default('http://localhost:3000'),
  API_URL: z.string().url().default('http://localhost:4000'),
  API_PORT: z.coerce.number().int().positive().default(4000),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL 必填'),
  /**
   * 运行时连接串（非特权角色）。
   *
   * 为什么必须与 DATABASE_URL 分开：后者通常是表 owner，
   * 而 PostgreSQL 的 RLS 对 owner 不生效 —— 多租户隔离会失效。
   * 生产环境由 packages/db/src/index.ts 强制要求。
   */
  RUNTIME_DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  S3_ENDPOINT: z.string().url().default('http://localhost:9000'),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('orbit-dev'),
  S3_ACCESS_KEY_ID: z.string().default('orbit'),
  S3_SECRET_ACCESS_KEY: z.string().default('orbit_dev_password'),
  S3_FORCE_PATH_STYLE: booleanish.default(true),

  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET 至少 32 字符'),
  JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET 至少 32 字符'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  JWT_REFRESH_TTL_SECONDS: z.coerce.number().int().positive().default(2_592_000),
  COOKIE_DOMAIN: z.string().default('localhost'),
  /** 32 字节 base64，用于租户 BYO 凭据的信封加密 */
  MASTER_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine((v) => v === undefined || v === '' || Buffer.from(v, 'base64').length === 32, {
      message: 'MASTER_ENCRYPTION_KEY 必须是 32 字节的 base64 字符串',
    }),

  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: optionalUrl,
  /**
   * 向量化模型（可选）。
   *
   * 为什么单独配置：chat 与 embedding 常常来自不同供应商
   * （很多推理服务商只提供 chat，没有 /embeddings）。
   *
   * 不配置时 embed 别名无候选，mbed() 会明确报错
   * 「alias embed 没有可用候选」—— 比静默用一个 chat 模型好。
   *
   * ⚠️ 模型输出维度必须是 PLATFORM_EMBEDDING_DIMENSIONS（1536，ADR-013），
   *    否则写入会被数据库 CHECK 约束拒绝。若模型支持 dimensions 参数降维，
   *    网关会自动传 1536。
   */
  EMBEDDING_MODEL: z.string().optional(),
  /** embedding 专用 baseURL；缺省复用 OPENAI_BASE_URL */
  EMBEDDING_BASE_URL: optionalUrl,
  /** embedding 专用 API key；缺省复用 OPENAI_API_KEY */
  EMBEDDING_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  GOOGLE_AI_API_KEY: z.string().optional(),
  DEEPSEEK_API_KEY: z.string().optional(),
  DASHSCOPE_API_KEY: z.string().optional(),
  MOONSHOT_API_KEY: z.string().optional(),
  LOCAL_OPENAI_COMPAT_BASE_URL: optionalUrl,

  SMTP_HOST: z.string().default('localhost'),
  SMTP_PORT: z.coerce.number().int().positive().default(1025),
  /**
   * 隐式 TLS（SMTPS，通常端口 465）。
   *
   * ⚠️ 安全问题：早期的发送器只有明文 TCP —— `AUTH LOGIN` 的用户名与密码
   *   是 base64（不是加密），邮件正文同样明文过网。等于把 SMTP 凭据
   *   交给链路上任何一个人。
   *
   *   现在默认按端口自动判断（465 → 隐式 TLS；其他端口走 STARTTLS 升级）。
   *   当服务端在非 465 端口却**只支持隐式 TLS** 时，用这个开关显式指定。
   *   非回环地址若两者都不成立，发送会被**拒绝**而不是降级为明文。
   */
  SMTP_SECURE: booleanish.default(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_FROM: z.string().default('Orbit <no-reply@orbit.local>'),

  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  BILLING_MODE: z.enum(['mock', 'stripe']).default('mock'),

  OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl,
  OTEL_SERVICE_NAME: z.string().default('orbit'),
  SENTRY_DSN: z.string().optional(),

  RATE_LIMIT_GLOBAL_PER_MIN: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_AUTH_PER_MIN: z.coerce.number().int().positive().default(20),
  /**
   * 可信反向代理跳数。
   *
   * ⚠️ **不能无条件 `trustProxy: true`。**
   *
   *   Fastify 开启 trustProxy 后会直接采信 X-Forwarded-For 的最后一跳作为
   *   `request.ip`。若前面没有受控代理（或跳数配多了），客户端可以任意伪造
   *   这个头 —— 每次换个 IP 就绕过全部 IP 限流，并污染审计日志里的 ip 字段。
   *
   * 取值含义（与 Fastify 的 trustProxy 语义一致）：
   *   0 = 前面没有代理，直接用 socket 地址（**默认，最安全**）
   *   1 = 前面有一层代理（最常见的 nginx / ALB）
   *   2 = 两层（CDN + nginx）
   *
   * 部署在代理后面时按实际层数设置；设错只会导致 IP 不准，
   * 不会像 true 那样让任何人都能伪造 —— 设少了是"取到代理 IP"，
   * 设多了才是"可被伪造"，所以宁可少设。
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
});

export type Env = z.infer<typeof envSchema>;

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
}

/**
 * 解析并冻结环境变量。任何调用方拿到的都是同一份已校验对象。
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const message = `环境变量校验失败：\n${formatIssues(parsed.error)}`;
    // 配置错误必须让进程立刻退出，不能静默降级
    throw new Error(message);
  }
  return Object.freeze(parsed.data);
}

let cached: Env | undefined;

/** 懒加载单例，方便测试里替换 process.env */
export function getEnv(): Env {
  cached ??= loadEnv();
  return cached;
}

/** 测试专用：清掉缓存，让下次 getEnv() 重新读取 process.env */
export function resetEnvCache(): void {
  cached = undefined;
}

export const isProduction = (): boolean => getEnv().NODE_ENV === 'production';
export const isDevelopment = (): boolean => getEnv().NODE_ENV === 'development';
export const isTest = (): boolean => getEnv().NODE_ENV === 'test';
