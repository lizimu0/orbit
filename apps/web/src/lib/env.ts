/**
 * 运行时环境变量。
 *
 * NEXT_PUBLIC_* 必须写成字面量形式（process.env.NEXT_PUBLIC_API_URL），
 * 否则 Next 的构建期内联不会生效。
 */

/** 后端 API 基地址，默认本地 4000 端口 */
export const API_BASE_URL = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000').replace(
  /\/+$/,
  '',
);

/** 站点信息（文档地址为占位外链，后续换成真实文档站） */
export const SITE = {
  name: 'Orbit',
  tagline: 'AI 原生 SaaS 平台',
  // TODO(M8): 换成真实文档站地址
  docsUrl: 'https://orbit.dev/docs',
} as const;
