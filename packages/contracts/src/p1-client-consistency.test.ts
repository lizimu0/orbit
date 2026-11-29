import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loginInputSchema, registerInputSchema } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

/**
 * P1-12 前后端校验必须同源，否则用户会在"表单通过但提交失败"之间反复。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('P1-12: 前端复用 contracts 的校验规则', () => {
  const validation = read('apps/web/src/lib/validation.ts');

  it('不再自己写 min(8)', () => {
    /**
     * 早期前端写死 `min(8)`，与 contracts 冲突：
     *   注册密码：前端 min(8) vs 后端 min(12) + 非纯数字
     *   登录密码：前端 min(8) vs 后端 min(1)
     *
     * 两种真实故障：
     *   1. 8-11 位密码注册 → 前端放行、后端 400（"表单没报错，提交才说太短"）
     *   2. 历史短密码登录 → 前端拦住，后端明明接受 → 用户无法登录
     */
    expect(validation).not.toMatch(/password: z\.string\(\)\.min\(8/);
  });

  it('直接导入 contracts 的 schema', () => {
    expect(validation).toMatch(
      /import \{ loginInputSchema, registerInputSchema \} from '@orbit\/contracts'/,
    );
    expect(validation).toMatch(/export const loginSchema = loginInputSchema/);
    expect(validation).toMatch(/export const registerSchema = registerInputSchema/);
  });

  it('注册要求 min(12)，登录只要求非空', () => {
    // 这两个断言直接读 contracts 的 schema，是行为的真实来源
    expect(
      registerInputSchema.safeParse({ email: 'a@b.co', password: '12345678', tenantName: 'ab' })
        .success,
    ).toBe(false);
    expect(
      registerInputSchema.safeParse({ email: 'a@b.co', password: '1234567890ab', tenantName: 'ab' })
        .success,
    ).toBe(true);

    // 登录不该校验强度：8 位历史密码必须能登录
    expect(loginInputSchema.safeParse({ email: 'a@b.co', password: '12345678' }).success).toBe(
      true,
    );
    expect(loginInputSchema.safeParse({ email: 'a@b.co', password: '' }).success).toBe(false);
  });
});

describe('P1-12: 审计统计不能混入游标条件', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');

  it('count 用不含游标的 filter', () => {
    /**
     * 早期 `count({ where: tenantWhere })` 的条件包含游标：
     * 翻页时 total 变成"剩余条数"而非总数 —— 加载 150 条后显示"共 50 条"。
     */
    expect(admin).toMatch(/const tenantFilter = \{/);
    expect(admin).toMatch(/const platformFilter = \{/);
    expect(admin).toMatch(/auditLog\.count\(\{ where: tenantFilter \}\)/);
    expect(admin).toMatch(/platformAuditLog\.count\(\{ where: platformFilter \}\)/);
    // 不能再用带游标的条件做统计
    expect(admin).not.toMatch(/auditLog\.count\(\{ where: tenantWhere \}\)/);
  });
});

describe('P1-12: 三个管理页的搜索都要防竞态', () => {
  for (const page of ['tenants', 'users', 'audit']) {
    it(`${page} 页使用 useLatestRequest`, () => {
      /**
       * 逐字搜索会连发多次请求，慢的旧响应可能覆盖新结果 ——
       * 用户看到的列表与输入的查询不符，且没有任何错误提示。
       */
      const src = read(`apps/web/src/app/admin/${page}/${page}-view.tsx`);
      expect(src).toMatch(/useLatestRequest/);
      expect(src).toMatch(/await latestRequest\(/);
      // 必须检查 null（表示结果已过时）
      expect(src).toMatch(/if \(!result\) return/);
    });
  }

  it('useLatestRequest 用自增序号判定', () => {
    const hook = read('apps/web/src/lib/hooks/use-latest-request.ts');
    expect(hook).toMatch(/seqRef\.current \+= 1/);
    expect(hook).toMatch(/mySeq !== seqRef\.current/);
  });
});
