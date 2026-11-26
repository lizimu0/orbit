import { defineConfig } from 'tsup';

/**
 * Worker 打包配置。与 apps/api 保持同一套规则：
 * 内部包内联，Prisma 与原生模块外置（原因见 apps/api/tsup.config.ts 的注释）。
 */
export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  noExternal: [/^@orbit\//],
  external: ['@prisma/client', '.prisma/client', '@prisma/engines', 'argon2', 'pino-pretty'],
  sourcemap: true,
  clean: true,
  splitting: false,
  dts: false,
  treeshake: true,
  banner: {
    js: [
      "import { createRequire as __orbitCreateRequire } from 'node:module';",
      'const require = __orbitCreateRequire(import.meta.url);',
    ].join('\n'),
  },
});
