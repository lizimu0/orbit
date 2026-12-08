#!/usr/bin/env node
/**
 * 校验文档里声明的测试数与实际一致。
 *
 * ── 为什么需要这个独立脚本 ──
 *
 *   `packages/contracts/src/delivery-doc.test.ts` **不能**在测试内部再跑一次
 *   vitest —— 那会递归启动整个测试套件。
 *
 *   于是它只能做方向性检查（"不是明显吹牛"），无法发现**数字过时**：
 *   文档写 599 而实际 834，旧断言完全能过。这与"只防高报不防低报"是同一个坑。
 *
 *   这个脚本在 vitest **之外**运行，读取 Vitest 的 JSON 测试报告，
 *   从而做精确比对。
 *
 * ── 用法 ──
 *
 *   node scripts/check-doc-numbers.mjs
 *
 *   CI 传入刚生成的 Vitest JSON 报告，本地无参数时运行完整套件。
 *   也可以在 pre-push 钩子里用，避免把过时数字推到远端。
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOC = join(repoRoot, 'docs', '09-delivery-status.md');

function fail(message) {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

function loadReport(path) {
  if (path) return JSON.parse(readFileSync(path, 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'orbit-doc-count-'));
  const reportPath = join(dir, 'vitest.json');
  try {
    console.log('运行测试套件以获取真实数字…');
    execFileSync(
      process.execPath,
      [
        fileURLToPath(import.meta.resolve('vitest/vitest.mjs')),
        'run',
        '--reporter=json',
        `--outputFile=${reportPath}`,
      ],
      {
        cwd: repoRoot,
        stdio: 'inherit',
      },
    );
    return JSON.parse(readFileSync(reportPath, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 若失败的套件碰巧有与文档相同的通过数，仍要让独立运行的检查失败。
if (process.argv.length > 3)
  fail('用法：node scripts/check-doc-numbers.mjs [Vitest JSON 报告路径]');
const report = loadReport(process.argv[2]);
if (
  !report?.success ||
  report.numFailedTests !== 0 ||
  report.numFailedTestSuites !== 0 ||
  !Number.isSafeInteger(report.numPassedTests) ||
  report.numPassedTests < 1 ||
  !Array.isArray(report.testResults) ||
  !report.testResults.length ||
  report.testResults.some((file) => file.status !== 'passed')
) {
  fail('需要完整且成功的 Vitest 测试报告。请先检查 `pnpm test` 的结果。');
}
const actualTests = report.numPassedTests;
// JSON 报告的 numPassedTestSuites 包括嵌套 describe，testResults 才逐文件统计。
const actualFiles = report.testResults.length;

// ── 2) 读文档里的声明 ──
const doc = readFileSync(DOC, 'utf8');

/**
 * ⚠️ **必须校验文档里的每一处声明，不能只看第一处（第十四轮）。**
 *
 *   早期用 `/✅\s+(\d+)\s+个通过/.exec(doc)` —— 只取**第一个**匹配。
 *   于是 docs/09 里同时存在 975 / 973 / 657 三个不同的测试数，
 *   脚本却一直绿：它只核对了 :42 那处，后面的 :83、:61 从未被检查。
 *
 *   同一份文档内部自相矛盾，比"数字过时"更糟 —— 读者不知道该信哪个。
 *
 *   现在把所有匹配都收集起来，逐个比对，并报出具体行号。
 */
function findAll(source, pattern) {
  const re = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  );
  const out = [];
  let m = re.exec(source);
  while (m !== null) {
    out.push({
      value: Number(m[1]),
      line: source.slice(0, m.index).split('\n').length,
      raw: m[0],
    });
    if (m[0].length === 0) re.lastIndex += 1;
    m = re.exec(source);
  }
  return out;
}

const claimedTestsAll = findAll(doc, /✅\s+(\d+)\s+个通过/);
if (claimedTestsAll.length === 0) fail('docs/09 中找不到「✅ N 个通过」形式的断言');

const claimedFilesAll = [
  ...findAll(doc, /(\d+)\s*个测试文件/),
  ...findAll(doc, /\bTest Files\s+(\d+)\s+passed/i),
];

/**
 * 文档里还用了**别的写法**描述测试数，同样必须核对。
 *
 * 实测发现三种并存：
 *   :42   ✅ 975 个通过              ← 上面那个模式管的
 *   :83   Tests 973 passed (973)     ← 粘贴的 vitest 摘要
 *   :61   （657 单测 + 119 项集成验证）← 叙述性引用
 *
 * 只核对第一种，另外两种就永远不会被发现 —— 而这正是
 * docs/09 里 975/973/657 三个数字并存的原因。
 */
const otherClaims = [
  ...findAll(doc, /\bTests\s+(\d+)\s+passed/i).map((c) => ({ ...c, kind: 'Tests N passed' })),
  ...findAll(doc, /(\d+)\s*单测/).map((c) => ({ ...c, kind: 'N 单测' })),
].filter((c) => !Number.isNaN(c.value));

// ── 3) 比对（逐处）──
console.log(`\n实际: 测试 ${actualTests} 个，文件 ${actualFiles} 个`);
console.log(
  `文档: 测试 ${claimedTestsAll.length} 处声明 → ${claimedTestsAll.map((c) => `${c.value}(:${c.line})`).join(', ')}`,
);
if (otherClaims.length > 0) {
  console.log(
    `      其他写法 ${otherClaims.length} 处 → ${otherClaims.map((c) => `${c.value}(:${c.line}, ${c.kind})`).join(', ')}`,
  );
}

const problems = [];

/** 所有"文档声称的测试数"，含三种写法 */
const allTestClaims = [
  ...claimedTestsAll.map((c) => ({ value: c.value, line: c.line, kind: '✅ N 个通过' })),
  ...otherClaims,
];

for (const claim of allTestClaims) {
  if (actualTests !== claim.value) {
    problems.push(
      `docs/09:${claim.line} 测试数不一致：写 ${claim.value}（${claim.kind}），` +
        `实际 ${actualTests}（差 ${actualTests - claim.value}）`,
    );
  }
}

/**
 * 同一份文档内部必须自洽：出现多个不同数字说明有人只更新了一处。
 * 这比"与实际不符"更容易被忽视 —— 因为它看起来"有一部分是对的"。
 */
const distinctTestClaims = [...new Set(allTestClaims.map((c) => c.value))];
if (distinctTestClaims.length > 1) {
  problems.push(
    `docs/09 内部自相矛盾：测试数出现 ${distinctTestClaims.join(' / ')} 等写法` +
      `（行号 ${allTestClaims.map((c) => c.line).join(', ')}）`,
  );
}

for (const claim of claimedFilesAll) {
  if (claim.value !== actualFiles) {
    problems.push(`docs/09:${claim.line} 测试文件数不一致：写 ${claim.value}，实际 ${actualFiles}`);
  }
}

/**
 * ── 4) AGENTS.md 与 README 里的同类数字 ──
 *
 * ── 为什么必须一起校验 ──
 *
 *   `AGENTS.md` 会被 AI 协作者自动加载，里面的数字是"事实基线"。
 *   它曾经写着 653 个测试（实际 958）、20 个页面（实际 21）——
 *   而当时的 CI 只校验 `docs/09`，所以这个错误活了很久没人发现。
 *
 *   一个会误导后续所有工作的事实错误，比代码注释写错严重得多。
 *   既然要校验，就把这类"数字事实"全覆盖。
 */
const AGENTS = join(repoRoot, 'AGENTS.md');
const README = join(repoRoot, 'README.md');

try {
  const agents = readFileSync(AGENTS, 'utf8');

  /**
   * 「pnpm test  # N 个单元测试」与叙述里的「N 单测」。
   *
   * ⚠️ README 早期没纳入这项校验：AGENTS.md 已经写到 1146 时，
   *   README 仍停在「1129 个单元测试」与「573 单测」—— 两个数字互相矛盾，
   *   且都和实际不符，CI 一直是绿的。现在两份文件同一口径、逐处核对。
   */
  const readme = readFileSync(README, 'utf8');
  for (const [name, source] of [
    ['AGENTS.md', agents],
    ['README.md', readme],
  ]) {
    const claims = [
      ...findAll(source, /pnpm test\s+#\s*(\d+)\s*个单元测试/),
      ...findAll(source, /(\d+)\s*单测/),
    ];
    for (const claim of claims) {
      if (claim.value !== actualTests) {
        problems.push(`${name}:${claim.line} 测试数不一致：写 ${claim.value}，实际 ${actualTests}`);
      }
    }
  }

  // 「web/  Next.js（N 个页面：...）」
  const { readdirSync } = await import('node:fs');
  const countPages = (dir) => {
    let n = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.next') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) n += countPages(full);
      else if (entry.name === 'page.tsx') n += 1;
    }
    return n;
  };
  const actualPages = countPages(join(repoRoot, 'apps', 'web', 'src', 'app'));

  for (const [name, source] of [
    ['AGENTS.md', agents],
    ['README.md', readme],
  ]) {
    const m = /(\d+)\s*个页面/.exec(source);
    if (m && Number(m[1]) !== actualPages) {
      problems.push(`${name} 页面数不一致：写 ${m[1]}，实际 ${actualPages}`);
    }
  }
} catch (error) {
  // 文件缺失不是本脚本的职责
  if (error.code !== 'ENOENT') throw error;
}

if (problems.length > 0) {
  console.error('\n文档数字与实际不符：');
  for (const p of problems) console.error(`  - ${p}`);
  fail('请更新对应文档后重试（docs/09 / AGENTS.md / README.md）。');
}

console.log('\n✅ 文档数字与实际一致');
