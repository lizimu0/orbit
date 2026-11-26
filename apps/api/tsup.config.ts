import { defineConfig } from 'tsup';

/**
 * API 打包配置。
 *
 * 关键点（踩过坑）：
 * 1. 内部包（@orbit/*）导出的是 TS 源码，必须内联（`noExternal`）。
 * 2. **但 @prisma/client 绝不能被内联**。它是 CJS + 动态 require('fs')/原生引擎，
 *    被 esbuild 打进 ESM 产物后会变成 `Dynamic require of "fs" is not supported`，
 *    构建能过、启动即崩。所以在 noExternal 里用负向断言排除它。
 * 3. 其余原生模块（argon2）同样保持 external，交给 node_modules 解析。
 */
export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  noExternal: [/^@orbit\//],
  external: [
    // Prisma：CJS + 原生引擎，必须外置
    '@prisma/client',
    '.prisma/client',
    '@prisma/engines',
    // 原生 binding
    'argon2',
    // 可选依赖，避免打包器尝试解析
    'pino-pretty',
  ],
  sourcemap: true,
  clean: true,
  splitting: false,
  dts: false,
  treeshake: true,
  banner: {
    // Prisma 客户端在 ESM 产物里仍可能走到 CJS 的 require，
    // 提供一个最小 shim 兜底（对无法静态解析的可选依赖尤其必要）。
    js: [
      "import { createRequire as __orbitCreateRequire } from 'node:module';",
      'const require = __orbitCreateRequire(import.meta.url);',
    ].join('\n'),
  },
});
