#!/usr/bin/env node
/**
 * 跨文件不变量检查（独立脚本）。
 *
 * ── 为什么既有 vitest 测试又有这个脚本 ──
 *
 *   规则本身在 `packages/contracts/src/invariants.test.ts` 里已经跑过一遍
 *   （A 部分断言当前代码库无违规）。但那个断言失败时，报错信息淹没在
 *   vitest 的汇总输出里，只显示"1 failed" —— 看不出**是哪一行违反了哪条规则**。
 *
 *   这个脚本给出可读报告（文件:行号 + 代码片段 + 为什么），
 *   适合放在 CI 里紧跟着 lint 跑，也方便开发者本地直接执行。
 *
 * ── 为什么用 tsx ──
 *
 *   规则只有一份实现，在 `packages/contracts/src/invariants/*.ts`。
 *   在这里重写一份 JS 版本必然漂移（那正是本脚本要防的问题）。
 *   所以通过 tsx 直接加载 TS 源。
 *
 *   注意：Windows 下动态 import 必须用 `file://` URL，
 *   直接传盘符路径会报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`。
 *
 * ── 用法 ──
 *
 *   node scripts/check-invariants.mjs
 *
 *   退出码 0 = 全部满足；1 = 有违规（会打印明细）。
 */

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

async function main() {
  // 注册 tsx，让 Node 能直接 import .ts
  register();

  const entry = pathToFileURL(
    join(repoRoot, 'packages', 'contracts', 'src', 'invariants', 'index.ts'),
  ).href;

  const { ALL_INVARIANTS, createRepoReader, runInvariants, formatViolations } = await import(entry);

  const repo = createRepoReader(repoRoot);
  const { violations, checkedFiles } = runInvariants(ALL_INVARIANTS, repo);

  console.log(`[invariants] ${ALL_INVARIANTS.length} 条规则，扫描 ${checkedFiles} 个文件`);

  if (violations.length === 0) {
    for (const inv of ALL_INVARIANTS) {
      console.log(`  ✓ ${inv.name}`);
    }
    console.log('\n✅ 全部满足\n');
    return 0;
  }

  console.error(formatViolations(violations));
  console.error(`\n❌ ${violations.length} 处违规\n`);
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
