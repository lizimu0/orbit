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

/**
 * 站点信息。
 *
 * ── `docsUrl` 为什么改成站内路径 ──
 *
 *   原来指向 `https://orbit.dev/docs` —— 那个域名**不存在**。
 *   首页的「文档」与侧边栏的「开发文档」点下去毫无反应，
 *   用户会以为整个前端坏了（实际其他功能都正常）。
 *
 *   现在指向站内 `/docs`：它渲染仓库里的 `docs/*.md`，
 *   与代码同源，改文档立即生效，也不依赖任何外部站点。
 */
export const SITE = {
  name: 'Orbit',
  tagline: 'AI 原生 SaaS 平台',
  docsUrl: '/docs',
} as const;
