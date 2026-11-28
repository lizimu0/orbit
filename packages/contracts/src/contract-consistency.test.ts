import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { API_KEY_SCOPE_DESCRIPTIONS, API_KEY_SCOPES, apiKeyScopeSchema } from './index.js';

/**
 * 契约单一来源测试。
 *
 * 为什么需要这些测试：
 *   API Key 的 scope 枚举此前在**三个地方**重复定义
 *   （后端 middlewale/auth.ts、api-keys/routes.ts、前端 credentials-api.ts）。
 *
 *   这类重复的破坏方式是静默的：新增一个 scope 时漏改任何一处，
 *   结果是「前端能选但后端 400 拒绝」或「后端支持但前端无法授予」。
 *   两种都是线上故障，而且单测、类型检查都发现不了
 *   （因为每处各自都是合法的）。
 *
 *   这些测试锁定「只能有一个来源」这个约束。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');

describe('API_KEY_SCOPES：单一来源', () => {
  it('枚举值符合预期（变更须有意识）', () => {
    // 这个断言的作用是「变更可见」：如果有人新增 scope，
    // 必须同时更新这里，从而在 code review 中被注意到。
    //
    // 2026-11-28 新增三项（P0-7）：SDK 暴露了 projects.create / projects.list /
    // knowledgeBases.create / knowledgeBases.delete，但枚举里没有对应 scope，
    // 导致这 4 个方法**永远 403** —— 文档说能用，实际调不通。
    expect([...API_KEY_SCOPES]).toEqual([
      'chat:write',
      'documents:read',
      'documents:write',
      'knowledge-bases:read',
      'knowledge-bases:write',
      'projects:read',
      'projects:write',
      'runs:read',
      'runs:write',
    ]);
  });

  it('schema 与常量完全一致（不能各写一份）', () => {
    for (const scope of API_KEY_SCOPES) {
      expect(apiKeyScopeSchema.safeParse(scope).success, `${scope} 应被 schema 接受`).toBe(true);
    }
    expect(apiKeyScopeSchema.safeParse('admin:everything').success).toBe(false);
  });

  it('每个 scope 都有展示文案（新增 scope 时强制补齐）', () => {
    for (const scope of API_KEY_SCOPES) {
      const meta = API_KEY_SCOPE_DESCRIPTIONS[scope];
      expect(meta, `${scope} 缺少展示文案`).toBeDefined();
      expect(meta.label.length).toBeGreaterThan(0);
      expect(meta.description.length).toBeGreaterThan(0);
    }
  });

  it('展示文案没有多余条目（删 scope 时强制清理）', () => {
    expect(Object.keys(API_KEY_SCOPE_DESCRIPTIONS).sort()).toEqual([...API_KEY_SCOPES].sort());
  });
});

describe('API_KEY_SCOPES：消费方不得重复硬编码', () => {
  /** 读取源文件，去掉注释后检查是否还有 scope 字面量列表 */
  function readSource(relativePath: string): string {
    return readFileSync(join(repoRoot, relativePath), 'utf8');
  }

  it('后端 api-keys/routes.ts 使用共享 schema 而非硬编码数组', () => {
    const source = readSource('apps/api/src/modules/api-keys/routes.ts');
    expect(source, '应引用 apiKeyScopeSchema').toContain('apiKeyScopeSchema');
    // 硬编码特征：z.enum([ 后面跟 'chat:write'
    expect(
      /z\.enum\(\[\s*'chat:write'/.test(source),
      'api-keys/routes.ts 不应再硬编码 scope 列表（会与 contracts 漂移）',
    ).toBe(false);
  });

  it('鉴权中间件从 contracts 重导出，而非自己维护一份', () => {
    const source = readSource('apps/api/src/middleware/auth.ts');
    expect(source, '应从 @orbit/contracts 引用').toMatch(/from '@orbit\/contracts'/);
    // 不应再有自己的一份字面量数组
    expect(
      /export const API_KEY_SCOPES = \[/.test(source),
      'middleware/auth.ts 不应自己定义 API_KEY_SCOPES 字面量',
    ).toBe(false);
  });

  it('前端从 contracts 派生，而非硬编码', () => {
    const source = readSource('apps/web/src/lib/credentials-api.ts');
    expect(source, '应从 @orbit/contracts 引用').toMatch(/from '@orbit\/contracts'/);
    expect(
      /value: 'chat:write'/.test(source),
      'credentials-api.ts 不应硬编码 scope 值（应映射共享枚举）',
    ).toBe(false);
  });
});

describe('跨进程契约：前端类型与后端 schema 形状一致', () => {
  it('API Key 列表项字段前后端同名', () => {
    const backend = readFileSync(join(repoRoot, 'apps/api/src/modules/api-keys/routes.ts'), 'utf8');
    const frontend = readFileSync(join(repoRoot, 'apps/web/src/lib/credentials-api.ts'), 'utf8');

    // 抽查最关键的身份字段：前后端必须同名，否则前端拿到 undefined
    for (const field of ['prefix', 'scopes', 'lastUsedAt']) {
      expect(backend, `后端 schema 应含 ${field}`).toContain(field);
      expect(frontend, `前端类型应含 ${field}`).toContain(field);
    }
  });

  it('账单明细的 kind 枚举前后端一致', () => {
    const backend = readFileSync(join(repoRoot, 'apps/api/src/modules/billing/routes.ts'), 'utf8');
    const frontend = readFileSync(join(repoRoot, 'apps/web/src/lib/billing-api.ts'), 'utf8');

    for (const kind of ['subscription', 'model_usage', 'overage', 'discount', 'adjustment']) {
      expect(backend, `后端应含 ${kind}`).toContain(kind);
      expect(frontend, `前端应含 ${kind}`).toContain(kind);
    }
  });
});
