import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 审计动作的跨端一致性。
 *
 * 问题：动作名在**两处**定义
 *   - 后端 apps/api/src/lib/audit.ts 的 AUDIT_ACTIONS
 *   - 前端 apps/web/src/lib/audit-api.ts 的 AUDIT_ACTION_META
 *
 * 这类重复的破坏方式是静默的：后端新增一个动作但前端漏改，
 * 审计页面会显示原始的 `xxx.yyy` 而不是中文描述 —— 不会报错，
 * 只是可读性退化，很难在测试中被发现。
 *
 * 这些测试用源码级比对来锁定一致性。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');

function readSource(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf8');
}

/** 从源码里抽取动作名字面量 */
function extractActions(source: string, pattern: RegExp): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(pattern)) {
    const value = match[1];
    if (value) found.add(value);
  }
  return [...found].sort();
}

describe('审计动作：前后端必须覆盖同一集合', () => {
  const backend = readSource('apps/api/src/lib/audit.ts');
  const frontend = readSource('apps/web/src/lib/audit-api.ts');

  const backendActions = extractActions(
    backend,
    /^\s+[A-Z][A-Z0-9_]*:\s+'([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)'/gm,
  );

  const frontendActions = extractActions(
    frontend,
    /^\s+'([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)':\s*\{\s*label:/gm,
  );

  it('后端定义了审计动作', () => {
    expect(backendActions.length).toBeGreaterThanOrEqual(10);
  });

  it('前端为每个后端动作都提供了展示文案', () => {
    const missing = backendActions.filter((action) => !frontendActions.includes(action));
    expect(
      missing,
      `前端 audit-api.ts 缺少这些动作的中文映射（会显示原始名）：${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('前端没有多余的动作（后端已删除但前端还留着）', () => {
    const extra = frontendActions.filter((action) => !backendActions.includes(action));
    expect(extra, `前端有后端不存在的动作（可能是拼写错误或已废弃）：${extra.join(', ')}`).toEqual(
      [],
    );
  });
});

describe('审计动作命名规范', () => {
  const backend = readSource('apps/api/src/lib/audit.ts');
  const backendActions = extractActions(
    backend,
    /^\s+[A-Z][A-Z0-9_]*:\s+'([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)'/gm,
  );

  it('全部使用 resource.action 的点分格式', () => {
    for (const action of backendActions) {
      expect(action, `${action} 格式不符`).toMatch(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/);
    }
  });

  it('安全关键动作必须存在', () => {
    // 合规审计的最低要求：这些操作如果没被记录，审计就是不完整的
    const critical = [
      'auth.login.succeeded',
      'auth.login.failed',
      'api_key.created',
      'api_key.revoked',
      'member.role_changed',
      'member.removed',
      'webhook.deleted',
    ];
    for (const action of critical) {
      expect(backendActions, `缺少关键审计动作：${action}`).toContain(action);
    }
  });
});
