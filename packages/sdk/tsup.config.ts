import { defineConfig } from 'tsup';

/**
 * SDK 打包。
 *
 * 与其他内部包不同，SDK 是**要发布给外部使用的**，所以：
 *   1. 必须产出 d.ts（用户需要类型），且**自包含**；
 *   2. 产物同时给 ESM 与 CJS：外部项目可能是任一模块系统。
 */
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  target: 'node18',
  platform: 'neutral',
  /**
   * ⚠️ `resolve: true` 是跨 workspace 包类型内联的**唯一有效开关**。
   *
   * 踩过的三个坑（依次尝试、前两个都无效）：
   *   1. `external: ['@orbit/contracts']` → d.ts 保留
   *      `export ... from '@orbit/contracts'`，消费方 TS2307
   *   2. `external: []` / `noExternal: ['@orbit/contracts']`
   *      → 只影响 JS 产物，d.ts 里的 import 语句**完全不变**
   *   3. `dts: { resolve: true }` → 真正把被引用包的类型**展开写进** d.ts
   *
   * 为什么必须内联：
   *   tarball 里 dependencies 声明为 `workspace:*`，外部 npm 无法解析
   *   （EUNSUPPORTEDPROTOCOL），消费方装不上 @orbit/contracts。
   *   而 SDK 源码里对它的引用全是 `import type`，运行时根本不需要它 ——
   *   把类型内联后，产物零依赖且类型可用。
   *
   * 实测（npm pack 后装进独立项目）：
   *   修复前：ESM/CJS 可用，但 tsc 报 TS2307，类型完全不可用
   *   修复后：ESM / CJS / 类型声明 三者均可用
   */
  dts: {
    resolve: true,
  },
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
});
