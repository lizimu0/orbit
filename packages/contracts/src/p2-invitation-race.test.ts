import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P2：邀请接受的并发正确性。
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

describe('P2: 接受邀请必须用行锁串行化', () => {
  const routes = read('apps/api/src/modules/members/invitation-routes.ts');
  const code = stripComments(routes);

  it('事务内对 invitations 行加 FOR UPDATE', () => {
    /**
     * `acceptedAt` 的检查在事务外，是典型 TOCTOU：
     * 两个并发请求同时通过检查 → 都进事务 → 都 try membership.create。
     *
     * 数据库层有 `(tenant_id, user_id)` 唯一约束兜底，**不会产生重复成员**，
     * 但第二个请求会拿到原始 P2002 → 500。
     * 而第 25 行的设计意图写的是「同一 token 重复提交应返回已接受」。
     */
    expect(code).toMatch(/SELECT id FROM invitations WHERE id = \$\{invitation\.id\} FOR UPDATE/);
  });

  it('捕获 P2002 并走幂等分支', () => {
    /**
     * FOR UPDATE 只锁「这一条邀请」；
     * 并发来自**两个不同 token** 时互不阻塞，仍可能同时 create。
     */
    expect(code).toMatch(/=== 'P2002'/);
    expect(code).toMatch(/alreadyMember: true/);
  });

  it('唯一约束冲突不向上冒泡成 500', () => {
    const idx = code.indexOf("=== 'P2002'");
    expect(idx).toBeGreaterThan(0);
    const block = code.slice(idx, idx + 700);
    // 非唯一约束错误必须重新抛出（不能吞掉所有错误）
    expect(block).toMatch(/if \(!isUniqueViolation\) throw error/);
  });
});

describe('回归锁定：邀请接受的其他防护', () => {
  const routes = read('apps/api/src/modules/members/invitation-routes.ts');
  const code = stripComments(routes);

  it('座位配额检查在「接受事务」之外（避免嵌套 withTenant）', () => {
    /**
     * `assertResourceQuota` 内部会另开 withTenant —— 放进接受事务里会占两条连接。
     *
     * ⚠️ 注意这个文件里有**三处** `withTenant(invitation.tenantId, ...)`，
     * 不能用第一个 indexOf 比较，必须锚定到接受那一段（它的下一行是 FOR UPDATE）。
     */
    const quotaIdx = code.indexOf("assertResourceQuota(invitation.tenantId, 'seats', 1)");
    // 接受事务的特征：紧跟着 FOR UPDATE
    const acceptTxIdx = code.indexOf(
      'SELECT id FROM invitations WHERE id = ${invitation.id} FOR UPDATE',
    );
    expect(quotaIdx).toBeGreaterThan(0);
    expect(acceptTxIdx).toBeGreaterThan(0);
    expect(quotaIdx, '配额检查应在接受事务之前').toBeLessThan(acceptTxIdx);
  });

  it('租户停用时拒绝接受邀请', () => {
    // 租户被停用（欠费/违规）后，之前发出的邀请不该还能加入
    expect(routes).toMatch(/invitation\.tenant\.status !== 'ACTIVE'/);
  });
});
