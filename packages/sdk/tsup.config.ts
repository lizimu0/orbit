import { defineConfig } from 'tsup';

/**
 * SDK 打包。
 *
 * 与其他内部包不同，SDK 是**要发布给外部使用的**，所以：
 *   1. 必须产出 d.ts（用户需要类型）；
 *   2. 不内联 @orbit/contracts —— 它只是类型来源，运行时不需要
 *      （`import type` 会被完全擦除）。
 *
 * 产物同时给 ESM 与 CJS：外部项目可能是任一模块系统。
 */
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  target: 'node18',
  platform: 'neutral',
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  // contracts 只用于类型：不打包进产物，避免把 zod 拖进来
  external: ['@orbit/contracts'],
  treeshake: true,
});
