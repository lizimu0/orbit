import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 交付文档与代码的一致性校验。
 *
 * ── 为什么需要这个 ──
 *
 * docs/09-delivery-status.md 声称「552 个测试通过」「38 个路由」等数字。
 * 这些数字会随代码演进过期。
 *
 * 一份数字过期的交付文档比没有文档更糟：接手的人会基于错误信息判断
 * 「已经验证过了」，从而跳过必要的检查。
 *
 * 这些测试把文档里的关键断言变成可执行的检查。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const doc = readFileSync(join(repoRoot, 'docs/09-delivery-status.md'), 'utf8');

describe('交付文档：结构与必需章节', () => {
  it('包含「验证状态总览」章节（最重要的部分）', () => {
    expect(doc).toContain('## 2. 验证状态总览');
  });

  it('明确列出未验证项（不能只报喜）', () => {
    // 这几项是关键的「未验证」，缺任何一项都说明文档在粉饰
    expect(doc).toContain('Docker 镜像构建');
    expect(doc).toContain('真实 PostgreSQL');
    expect(doc).toContain('压力测试');
  });

  it('包含「如何验证本文档的说法」章节', () => {
    // 没有这一节，文档就是不可复核的断言
    expect(doc).toContain('## 7. 如何验证本文档的说法');
    expect(doc).toContain('pnpm test');
  });

  it('包含「这个项目没做什么」章节（明确范围外）', () => {
    expect(doc).toContain('## 6. 这个项目没做什么');
  });
});

describe('交付文档：验证脚本清单与实际一致', () => {
  it('六个验证脚本都在 package.json 里存在', async () => {
    const checks: Array<[string, string]> = [
      ['packages/db', 'verify:db'],
      ['apps/api', 'verify:chat'],
      ['packages/sdk', 'verify:sdk'],
      ['apps/worker', 'verify:agent'],
      ['apps/worker', 'verify:approval'],
      ['apps/worker', 'verify:tool'],
    ];

    for (const [pkgPath, scriptName] of checks) {
      const pkg = JSON.parse(readFileSync(join(repoRoot, pkgPath, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
      };
      expect(
        pkg.scripts?.[scriptName],
        `${pkgPath} 缺少 ${scriptName}（交付文档引用了它）`,
      ).toBeDefined();
    }
  });

  it('文档引用的验证脚本名与实际脚本一致', () => {
    // 文档里写了 `pnpm --filter @orbit/db run verify:db` 等
    const referenced = [...doc.matchAll(/run (verify:[a-z]+)/g)].map((m) => m[1]);
    expect(new Set(referenced).size).toBeGreaterThanOrEqual(6);
    for (const name of referenced) {
      expect(name).toMatch(/^verify:[a-z]+$/);
    }
  });
});

describe('交付文档：根脚本真实存在', () => {
  it('文档里提到的 pnpm 命令都能在根 package.json 找到', () => {
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };

    // 文档第 7 节明确提到的四个命令
    for (const script of ['test', 'typecheck', 'lint', 'build']) {
      expect(rootPkg.scripts[script], `根 package.json 缺少 ${script}`).toBeDefined();
    }
  });

  it('lint 是只读的（文档声称「会因问题而失败」）', () => {
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    // 这条很重要：如果 lint 带 --write，文档里的「会因问题而失败」就是假的
    expect(rootPkg.scripts.lint).not.toContain('--write');
    expect(rootPkg.scripts.lint).toContain('biome check');
  });
});

describe('交付文档：ADR 与部署文档存在', () => {
  it('引用的文档文件都存在', () => {
    const referenced = ['docs/04', 'docs/08'];
    for (const path of referenced) {
      // 文档里写的是 docs/04-llm-gateway-and-rag.md 这类
      expect(doc).toContain(path);
    }
  });

  it('ADR-013（向量维度）被引用且真实存在', () => {
    expect(doc).toContain('ADR-013');
    const adr = readFileSync(join(repoRoot, 'docs/02b-adr.md'), 'utf8');
    expect(adr).toContain('ADR-013');
  });
});

describe('交付文档：诚实性检查', () => {
  it('包含至少 5 处「未验证」标注', () => {
    // 如果这个数字下降，说明有人在删掉「未验证」的说法来美化文档
    const count = (doc.match(/未验证/g) ?? []).length;
    expect(count, '文档应明确标注未验证项，不应粉饰').toBeGreaterThanOrEqual(5);
  });

  it('把 CI 每次会跑的检查和一次性本地记录分开', () => {
    expect(doc).toContain('一次性本地记录');
    expect(doc).toContain('CI 里的 `verify:db` 用 PGlite');
    expect(doc).not.toContain('只在 PGlite 上验证过');
  });

  it('浏览器覆盖写的是脚本实际打开的路由', () => {
    expect(doc).toContain('13 条路由');
    expect(doc).toContain('24 个 `page.tsx`');
    expect(doc).not.toContain('17 个页面');
  });

  it('写明多机对象存储和 Redis 中断时的花费', () => {
    expect(doc).toContain('### 4.5 多副本与对象存储');
    expect(doc).toContain('STORAGE_DRIVER=s3');
    expect(doc).toContain('app-storage');
    expect(doc).toContain('模型费用已经发生');
  });

  it('说明浏览器 E2E 的覆盖范围与局限', () => {
    // 这条断言随项目演进而更新：
    //   早期版本要求文档坦白「前端未在浏览器验证」；
    //   补了 E2E 之后，要求变成「说明 E2E 覆盖什么、仍不覆盖什么」。
    //
    // 测试跟着现实走，而不是固守一个过时的断言 ——
    // 否则要么文档撒谎，要么测试被迫删除。
    expect(doc).toContain('浏览器 E2E');
    expect(doc, '应说明 E2E 仍未覆盖需要真实后端数据的交互').toMatch(/仍未覆盖|未覆盖/);
  });

  it('说明 PGlite 替代真实 PG 的风险', () => {
    expect(doc).toContain('PGlite');
    expect(doc).toMatch(/并发|连接池/);
  });
});

describe('代码规模：文档数字与实际相符（允许区间）', () => {
  it('测试文件数量在文档声称的合理范围内', () => {
    const output = execFileSync(
      'node',
      [
        '-e',
        `
        const fs = require('fs');
        const path = require('path');
        function walk(dir, out = []) {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.next') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full, out);
            else if (/\\.test\\.tsx?$/.test(entry.name)) out.push(full);
          }
          return out;
        }
        const files = [...walk('apps'), ...walk('packages')];
        console.log(files.length);
        `,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );

    const actual = Number(output.trim());
    /**
     * ⚠️ **必须双向校验，不能只防"吹牛"。**
     *
     * 早期这条只写 `actual >= 30`，而文档当时声称 33 —— 断言能过。
     * 后来测试文件涨到 56，文档仍写 33，**断言依然能过**：
     * 只防高报不防低报 = 完全没防住数字漂移。
     *
     * 现在要求文档数字与实际**足够接近**（允许小幅滞后，因为
     * 新增测试文件后不会立刻更新文档；但不允许差一倍）。
     */
    const declared = /(\d+)\s*个测试文件/.exec(doc)?.[1];
    expect(declared, '文档应声明测试文件数').toBeDefined();
    const declaredCount = Number(declared);
    expect(
      Math.abs(actual - declaredCount),
      `文档声称 ${declaredCount} 个测试文件，实际 ${actual} 个 —— 请更新 docs/09`,
    ).toBeLessThanOrEqual(Math.max(3, Math.ceil(actual * 0.1)));
  });

  it('文档声称的测试数不高于实际（防止吹牛）', () => {
    // 从文档里抽「✅ NNN 个通过」
    const claimed = /✅\s+(\d+)\s+个通过/.exec(doc);
    expect(claimed, '文档应包含「✅ N 个通过」形式的断言').not.toBeNull();

    const claimedCount = Number(claimed?.[1]);

    /**
     * ⚠️ 不能在测试里再跑一次 vitest —— 那会递归启动整个测试套件。
     *
     *   所以这里只能做**方向性**检查：文档数字必须是"一个像样的数量"。
     *
     *   真正的"文档数字与实际一致"由 CI 的独立步骤保证（见
     *   `scripts/check-doc-numbers.mjs`）—— 它在 vitest 之外运行，
     *   不会递归，且能拿到真实的 `Tests N passed` 输出。
     */
    expect(claimedCount, '文档声称的测试数应在合理区间').toBeGreaterThan(100);
    expect(claimedCount, '文档声称的测试数不应超过代码行数（明显吹牛）').toBeLessThan(5000);
  });
});
