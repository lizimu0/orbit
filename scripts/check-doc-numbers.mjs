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
 *   这个脚本在 vitest **之外**运行，能拿到真实的 `Tests N passed` 输出，
 *   从而做精确比对。
 *
 * ── 用法 ──
 *
 *   node scripts/check-doc-numbers.mjs
 *
 *   在 CI 里放在 `pnpm test` 之后（复用它的输出，或自己跑一次）。
 *   也可以在 pre-push 钩子里用，避免把过时数字推到远端。
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOC = join(repoRoot, 'docs', '09-delivery-status.md');

/** 允许的滞后：新增测试后文档不会立刻更新，但不允许差太多 */
const TEST_COUNT_TOLERANCE = 0;

function fail(message) {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

// ── 1) 拿实际测试数（独立进程，不在 vitest 里）──
console.log('运行测试套件以获取真实数字…');
let output;
try {
  output = execFileSync('npx', ['vitest', 'run', '--reporter=dot'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (error) {
  // vitest 非零退出说明测试本身有失败 —— 那不是本脚本要报告的问题
  output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
}

// ⚠️ 必须先剥 ANSI 转义：CI=true 时 vitest 强制彩色输出（即使 stdout 是管道），
// 「Tests」与数字之间隔着 \x1b[22m\x1b[1m\x1b[32m 这类序列，
// /\s+/ 匹配不到 → 永远报「无法解析测试数」。
// 这一步在 CI 静默坏了很久，因为 verify job 在更早的单元测试步骤就挂了，
// 根本走不到这里。
// biome-ignore lint/suspicious/noControlCharactersInRegex: 剥 ANSI 转义序列就必须匹配 ESC(0x1b) 控制字符本身，有意为之。
const plain = output.replace(/\x1b\[[0-9;]*m/g, '');
// 有失败时格式是「Tests  2 failed | 973 passed (975)」——
// 失败计数插在 Tests 与 passed 之间，用 [^\n]*? 跳过它，锁定 passed 前的数字。
const testsMatch = /Tests[^\n]*?(\d+)\s+passed/.exec(plain);
const filesMatch = /Test Files[^\n]*?(\d+)\s+passed/.exec(plain);

if (!testsMatch) {
  fail('无法从 vitest 输出中解析测试数。请先确认 `pnpm test` 能正常跑完。');
}

const actualTests = Number(testsMatch[1]);
const actualFiles = filesMatch ? Number(filesMatch[1]) : null;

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

const claimedFilesAll = findAll(doc, /(\d+)\s*个测试文件/);
const claimedFiles = claimedFilesAll.length > 0 ? claimedFilesAll[0].value : null;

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
console.log(`\n实际: 测试 ${actualTests} 个${actualFiles ? `，文件 ${actualFiles} 个` : ''}`);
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
  if (Math.abs(actualTests - claim.value) > TEST_COUNT_TOLERANCE) {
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

if (actualFiles !== null && claimedFiles !== null) {
  const tolerance = Math.max(3, Math.ceil(actualFiles * 0.1));
  if (Math.abs(actualFiles - claimedFiles) > tolerance) {
    problems.push(`测试文件数不一致：文档 ${claimedFiles}，实际 ${actualFiles}`);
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
