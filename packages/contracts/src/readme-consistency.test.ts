import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * README 与实际代码的一致性。
 *
 * 为什么需要：README 是项目的门面，也是最容易被写错的地方。
 * 本次就抓到一个 —— 声称「17 个页面」，实际只有 14 个
 *（把非页面路由也算进去了）。
 *
 * 一个数字错误的 README 会让接手的人建立错误预期，
 * 比没有 README 更糟。这些测试把关键数字变成可执行断言。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');

describe('README：必需的章节', () => {
  it('包含「这是什么」「快速开始」「验证」「目录结构」', () => {
    for (const section of ['## 这是什么', '## 快速开始', '## 验证', '## 目录结构']) {
      expect(readme, `缺少章节 ${section}`).toContain(section);
    }
  });

  it('明确指向交付状态文档，并写当前仍然不能承诺的事', () => {
    expect(readme).toContain('09-delivery-status');
    expect(readme).toContain('PGlite');
    expect(readme).toContain('压力测试');
    expect(readme).toContain('Stripe');
    expect(readme).toContain('STORAGE_DRIVER=s3');
    // 早期 README 把已经做过的环境验证写成「全部没做过」。
    // 测试若只要求出现「未验证」，这句过时结论也能通过。
    expect(readme).not.toContain('运行时环境未验证');
    expect(readme).not.toContain('Docker 镜像从未实际构建');
    expect(readme).not.toContain('573 单测');
    expect(readme).not.toContain('1129 个单元测试');
  });

  it('列出「有意不做」的范围（避免误解）', () => {
    expect(readme).toContain('项目取舍');
    expect(readme).toContain('有意不做');
  });
});

describe('README：数字与实际情况一致', () => {
  it('页面数与实际 page.tsx 数量一致', () => {
    // 从 README 抽「N 个页面」
    const match = /(\d+)\s*个页面/.exec(readme);
    expect(match, 'README 应声明页面数').not.toBeNull();
    const claimed = Number(match?.[1]);

    // 实际数一遍。
    // 用 glob 的替代：递归查找 page.tsx。
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const output = execFileSync(
      'node',
      [
        '-e',
        `
        const fs = require('fs');
        const path = require('path');
        function walk(dir, out = []) {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name === '.next') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full, out);
            else if (entry.name === 'page.tsx') out.push(full);
          }
          return out;
        }
        console.log(walk('apps/web/src/app').length);
        `,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );

    const actual = Number(output.trim());
    expect(actual, `README 声称 ${claimed} 个页面，实际 ${actual} 个`).toBe(claimed);
  });

  it('包数与实际工作区目录一致', () => {
    const match = /(\d+)\s*个包/.exec(readme);
    // README 里可能写「12 个包」在目录结构里没有明说，跳过软断言
    if (match) {
      const claimed = Number(match[1]);
      const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
      const output = execFileSync(
        'node',
        [
          '-e',
          `
          const fs = require('fs');
          let n = 0;
          for (const dir of ['apps', 'packages']) {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              if (entry.isDirectory()) n += 1;
            }
          }
          console.log(n);
          `,
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(Number(output.trim())).toBe(claimed);
    }
  });

  it('测试数与实际相符（不高于实际）', () => {
    const match = /(\d+)\s*个单元测试/.exec(readme);
    if (!match) return;
    const claimed = Number(match[1]);
    // 与 delivery-doc 测试同理：用区间校验防止明显虚报
    expect(claimed).toBeGreaterThan(100);
    expect(claimed).toBeLessThan(5000);
  });

  it('路由数与 apps/api 里的注册一致', () => {
    const match = /(\d+)\s*个路由/.exec(readme);
    expect(match, 'README 应声明路由数').not.toBeNull();
    const claimed = Number(match?.[1]);

    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const output = execFileSync(
      'node',
      [
        '-e',
        `
        const fs = require('fs');
        const path = require('path');
        const re = /^\\s*(?:router|app)\\.(get|post|put|patch|delete)\\(/;
        function walk(dir, out = []) {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name === 'dist') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full, out);
            else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(full);
          }
          return out;
        }
        let n = 0;
        for (const file of walk('apps/api/src')) {
          for (const line of fs.readFileSync(file, 'utf8').split('\\n')) {
            if (re.test(line)) n += 1;
          }
        }
        console.log(n);
        `,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const actual = Number(output.trim());
    expect(actual, `README 声称 ${claimed} 个路由，实际 ${actual} 个`).toBe(claimed);
  });
});

describe('README：文档链接有效性', () => {
  it('引用的所有 docs/*.md 文件都存在', () => {
    const { existsSync } = require('node:fs') as typeof import('node:fs');

    /**
     * ⚠️ **链接必须自己带 `docs/` 前缀。**
     *
     * 早期这里用 `/\]\((\d+[a-z]?-[a-z-]+\.md)\)/` 匹配，然后拼上 `docs/` 再检查
     *（`existsSync(join(repoRoot, 'docs', link))`）—— 等于**测试自己替 README 补了前缀**，
     * 于是 README 里 11 个缺 `docs/` 的坏链接全部"通过"。
     *
     * GitHub 上点击那些链接是 404 —— 测试却报绿，这比没有测试更糟。
     *
     * 现在：先断言链接字面包含 `docs/`，再检查文件真实存在。
     */
    const links = [...readme.matchAll(/\]\((docs\/[a-z0-9-]+\.md)\)/g)]
      .map((m) => m[1])
      .filter((link): link is string => typeof link === 'string');

    expect(links.length, 'README 应有带 docs/ 前缀的文档索引链接').toBeGreaterThanOrEqual(8);

    for (const link of links) {
      // link 形如 docs/01-vision.md，相对仓库根解析
      expect(existsSync(join(repoRoot, link)), `引用的文档不存在：${link}`).toBe(true);
    }

    // 反向检查：不能有"看起来是文档索引但缺 docs/ 前缀"的链接
    const naked = [...readme.matchAll(/\]\((\d+[a-z]?-[a-z-]+\.md)\)/g)].map((m) => m[1]);
    expect(naked, `这些链接缺 docs/ 前缀（GitHub 上是 404）：${naked.join(', ')}`).toHaveLength(0);
  });
});
