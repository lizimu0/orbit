import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { type Invariant, lineAt, type Violation } from './framework.js';

/**
 * 允许调用 `withBypass` 的文件。
 *
 * 新增一行之前先写清两件事：为什么此刻没有单一租户上下文，
 * 以及查询或写入怎样收窄到「当前用户 / 当前凭证 / 平台管理员」。
 * 只改文档、不改这个数组，`pnpm check:invariants` 不会放过新调用。
 *
 * 请求路径（还没有租户，或已经过平台管理员门禁）：
 * - identity.ts — 按当前 userId 列出自己的 membership，只读
 * - middleware/auth.ts — 按密钥哈希反查 API Key
 * - auth/routes.ts — 登录失败时写 platform_audit_logs（该表只允许 bypass 插入）
 * - auth/service.ts — 注册时创建用户、租户、成员和订阅
 * - invitation-routes.ts — 按邀请 token 哈希读取
 * - tenants/routes.ts — 全局 slug 是否占用，并为当前用户创建新租户
 * - admin/routes.ts — 跨租户读写；每个路由都挂 platformAdminGuards
 *
 * 没有单租户上下文的作业：
 * - usage-rollup.ts — 为所有租户做用量汇总
 * - billing-invoice.ts — 跨租户出账
 * - subscription-lifecycle.ts — 试用到期降级
 * - retention.ts — 按保留期删除过期文档和会话
 * - usage-pricing.ts — model_prices 是全局表；调用方没带事务时在这里读价
 * - seed.ts — 种子数据
 */
export const BYPASS_ALLOWLIST = [
  'apps/api/src/lib/identity.ts',
  'apps/api/src/middleware/auth.ts',
  'apps/api/src/modules/auth/routes.ts',
  'apps/api/src/modules/auth/service.ts',
  'apps/api/src/modules/members/invitation-routes.ts',
  'apps/api/src/modules/tenants/routes.ts',
  'apps/api/src/modules/admin/routes.ts',
  'apps/worker/src/processors/usage-rollup.ts',
  'packages/db/src/billing-invoice.ts',
  'packages/db/src/subscription-lifecycle.ts',
  'packages/db/src/retention.ts',
  'packages/db/src/usage-pricing.ts',
  'packages/db/src/seed.ts',
] as const;

const ALLOWED = new Set<string>(BYPASS_ALLOWLIST);

const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', 'coverage', '.turbo']);

/**
 * 仓库根在 invariants 目录的上四级：
 * invariants → src → contracts → packages → 仓库根。
 */
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

function listTsSources(repoRoot: string): string[] {
  const out: string[] = [];

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!/\.tsx?$/.test(entry.name)) continue;
      out.push(relative(repoRoot, join(dir, entry.name)).split('\\').join('/'));
    }
  };

  for (const top of ['apps', 'packages']) {
    walk(join(repoRoot, top));
  }

  // 扫到的文件过少通常是 repoRoot 算错。空清单会让这条规则静默放行所有新调用。
  if (out.length < 50) {
    throw new Error(`withBypass 扫描范围异常（${out.length} 个文件）。repoRoot=${repoRoot}`);
  }

  return out.sort();
}

/** 泛型调用和泛型声明具有相同的名字前缀，按 TypeScript 的调用节点定位。 */
export function findWithBypassCalls(
  source: string,
  file = 'source.ts',
): Array<{ index: number; line: number }> {
  if (!source.includes('withBypass')) return [];
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const names = new Set(['withBypass']);
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      if (binding.propertyName?.text === 'withBypass') names.add(binding.name.text);
    }
  }
  const hits: Array<{ index: number; line: number }> = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const matches =
        (ts.isIdentifier(expr) && names.has(expr.text)) ||
        (ts.isPropertyAccessExpression(expr) && expr.name.text === 'withBypass') ||
        (ts.isElementAccessExpression(expr) &&
          ts.isStringLiteral(expr.argumentExpression) &&
          expr.argumentExpression.text === 'withBypass');
      if (matches) {
        const index = expr.getStart(parsed);
        hits.push({ index, line: parsed.getLineAndCharacterOfPosition(index).line + 1 });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return hits;
}

function checkBypassAllowlist(file: string, source: string): Violation[] {
  const calls = findWithBypassCalls(source, file);
  if (ALLOWED.has(file)) {
    if (calls.length > 0) return [];
    return [
      {
        file,
        line: 1,
        snippet: lineAt(source, 1),
        reason: '已登记但没有 withBypass( 调用。请从 BYPASS_ALLOWLIST 删除，避免登记表腐烂',
      },
    ];
  }

  return calls.map((call) => ({
    file,
    line: call.line,
    snippet: lineAt(source, call.line),
    reason: '该文件不在 BYPASS_ALLOWLIST 中。新增调用要先写明为什么能关掉 RLS，以及查询如何收窄',
  }));
}

export const bypassMustBeAllowlisted: Invariant = {
  name: 'withBypass 只能出现在登记过的文件里',
  why:
    'withBypass 会关掉 FORCE RLS。安全文档曾写全仓库只有两处，' +
    '新增调用没有任何检查，于是请求路径上的旁路越加越多也不失败',
  files: [...new Set([...listTsSources(REPO_ROOT), ...BYPASS_ALLOWLIST])],
  sourceKind: 'raw',
  check: checkBypassAllowlist,
};

export const bypassInvariants: Invariant[] = [bypassMustBeAllowlisted];
