import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P2：前端数据加载的竞态防护。
 *
 * 共同症状：用户切换筛选/时间范围/知识库后，界面显示的是**上一次**的数据。
 * 没有报错、没有加载态残留，看起来完全正常 —— 最难被发现的一类 UI 缺陷。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');

describe('竞态防护：所有「可切换参数」的页面都必须有守卫', () => {
  /**
   * 判定标准：`load` 的依赖数组里出现**用户可变的参数**
   *（时间范围、筛选器、选中的实体）时，必须有防竞态措施。
   *
   * 依赖为 `[load]` 或 `[]` 的页面只会加载一次（或串行重载），没有竞态。
   */
  const PAGES_WITH_SWITCHABLE_PARAMS = [
    {
      file: 'apps/web/src/app/(dashboard)/usage/usage-view.tsx',
      param: 'days',
      why: '时间范围 7/30/90 天切换',
    },
    {
      file: 'apps/web/src/app/(dashboard)/audit/audit-view.tsx',
      param: 'action / from / to',
      why: '三个筛选器',
    },
    {
      file: 'apps/web/src/app/admin/overview-view.tsx',
      param: 'days',
      why: '平台统计的时间范围',
    },
    {
      file: 'apps/web/src/app/admin/tenants/tenants-view.tsx',
      param: 'status / planTier / q',
      why: '筛选 + 搜索',
    },
    {
      file: 'apps/web/src/app/admin/users/users-view.tsx',
      param: 'q / adminsOnly',
      why: '搜索 + 仅管理员',
    },
    {
      file: 'apps/web/src/app/admin/audit/audit-view.tsx',
      param: 'platformOnly',
      why: '平台事件过滤',
    },
  ];

  for (const page of PAGES_WITH_SWITCHABLE_PARAMS) {
    it(`${page.file.split('/').slice(-2)[0]} 页有竞态守卫（${page.why}）`, () => {
      const src = read(page.file);
      expect(src, `依赖 ${page.param} 会因用户操作重新请求`).toMatch(
        /latestRequest|currentBaseRef/,
      );
      // 守卫必须真的用在 await 上，不能只是引入
      expect(stripComments(src)).toMatch(/await latestRequest\(/);
    });
  }

  it('知识库页用 ref 记录当前选中的库（切换时丢弃旧响应）', () => {
    /**
     * `loadDocs(id)` 的旧响应若晚到，会把 A 库的文档写进正在显示 B 库的界面。
     * 用 ref 记录"当前应该显示哪个库"，返回时比对。
     */
    const src = read('apps/web/src/app/(dashboard)/knowledge/knowledge-view.tsx');
    expect(src).toMatch(/currentBaseRef/);
    expect(src).toMatch(/currentBaseRef\.current === knowledgeBaseId/);
    // 切到未选中时必须置空，否则在途请求仍会写进来
    expect(src).toMatch(/currentBaseRef\.current = null/);
  });

  it('useLatestRequest 用自增序号判定', () => {
    const hook = read('apps/web/src/lib/hooks/use-latest-request.ts');
    expect(hook).toMatch(/seqRef\.current \+= 1/);
    expect(hook).toMatch(/mySeq !== seqRef\.current/);
    // 过时结果返回 null，调用方必须检查
    expect(hook).toMatch(/return null/);
  });
});

describe('竞态防护：调用方必须检查 null', () => {
  const files = [
    'apps/web/src/app/(dashboard)/usage/usage-view.tsx',
    'apps/web/src/app/(dashboard)/audit/audit-view.tsx',
    'apps/web/src/app/admin/overview-view.tsx',
  ];

  for (const file of files) {
    it(`${file.split('/').slice(-2)[0]} 在结果为 null 时不写 state`, () => {
      // 不检查 null 的话，守卫形同虚设：过时结果照样会被 setState
      const src = stripComments(read(file));
      const idx = src.indexOf('await latestRequest(');
      expect(idx).toBeGreaterThan(0);
      const block = src.slice(idx, idx + 900);
      expect(block).toMatch(/if \(!result\) return/);
    });
  }
});
