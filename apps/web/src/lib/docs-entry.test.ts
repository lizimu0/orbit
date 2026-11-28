import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 站内文档入口的一致性。
 *
 * 背景：`SITE.docsUrl` 原本是 `https://orbit.dev/docs`（一个不存在的域名），
 * 首页的「文档」与侧边栏的「开发文档」点下去毫无反应 ——
 * 用户会以为整个前端坏了。现在改为站内 `/docs`。
 *
 * 这个测试锁三件容易再次出错的事：
 *   1. `docsUrl` 不能指回外部域名
 *   2. 站内链接**不能带 `target="_blank"`**（会新开标签页，当前页无变化）
 *   3. 文档页必须真的存在，且只渲染白名单里的文件
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('文档入口：指向站内页面', () => {
  const env = read('apps/web/src/lib/env.ts');

  it('docsUrl 是站内路径，不是外部域名', () => {
    expect(env).toMatch(/docsUrl: '\/docs'/);
    expect(env).not.toMatch(/docsUrl: 'https?:\/\//);
  });
});

describe('文档入口：站内链接不能带 target=_blank', () => {
  /**
   * 这是我在修复过程中**实际踩到的坑**：
   *
   *   `docsUrl` 从外链改成 `/docs` 后，原来那行 `target="_blank"` 还在。
   *   点击会**新开一个标签页**，而当前页 URL 不变 ——
   *   用户看到的就是"点了没反应"。
   *
   *   E2E 实测抓到的：点击后 `page.url()` 仍然是 `/dashboard`。
   */
  const files = [
    'apps/web/src/components/dashboard/dashboard-shell.tsx',
    'apps/web/src/app/page.tsx',
  ];

  for (const file of files) {
    it(`${file.split('/').slice(-1)[0]} 里 docsUrl 链接没有 target=_blank`, () => {
      const src = read(file);
      // 抓 `SITE.docsUrl` 之后 200 字符内的内容，看有没有 target="_blank"
      const matches = [...src.matchAll(/SITE\.docsUrl\}([\s\S]{0,200})/g)];
      expect(matches.length, '应该有文档链接').toBeGreaterThan(0);
      for (const m of matches) {
        expect(m[1], 'docsUrl 已是站内路径，不能带 target="_blank"').not.toContain(
          'target="_blank"',
        );
      }
    });
  }
});

describe('文档页：白名单与渲染', () => {
  const page = read('apps/web/src/app/(dashboard)/docs/page.tsx');

  it('用白名单常量，不直接拼用户输入', () => {
    /**
     * `?doc=../../.env` 这类输入若直接拼进 `join(DOCS_ROOT, ...)`，
     * 会读到仓库里的任意文件。
     */
    expect(page).toMatch(/const DOCS = \[/);
    expect(page).toMatch(/DOCS\.find\(\(d\) => d\.slug === doc\)/);
    // 实际读文件时用的是常量里的 slug
    expect(page).toMatch(/join\(DOCS_ROOT, `\$\{current\.slug\}\.md`\)/);
  });

  it('白名单覆盖了仓库里全部 docs/*.md', () => {
    const { readdirSync } = require('node:fs') as typeof import('node:fs');
    const docsDir = join(repoRoot, 'docs');
    const actual = readdirSync(docsDir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => f.replace(/\.md$/, ''))
      .sort();

    const declared = [...page.matchAll(/slug: '([^']+)'/g)].map((m) => m[1]).sort();

    // 新增文档却忘了加进白名单 → 那个文件在页面上看不到
    expect(declared).toEqual(actual);
  });
});
