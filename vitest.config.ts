import { defineConfig } from 'vitest/config';

/**
 * 根级 vitest 配置。
 *
 * 每个包/应用可以有自己的覆盖配置；这里只定义公共默认值。
 * 注意：单元测试**不依赖**数据库与 Redis —— 需要真依赖的集成测试放在
 * `*.integration.test.ts`，在 CI 里用 Testcontainers 单独跑。
 */
export default defineConfig({
  test: {
    include: ['**/src/**/*.test.ts', '**/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/*.integration.test.ts'],
    environment: 'node',
    globals: false,
    reporters: ['default'],
    clearMocks: true,
    testTimeout: 15_000,
  },
});
