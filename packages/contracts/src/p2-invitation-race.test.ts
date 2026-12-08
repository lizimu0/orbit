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

  it('座位配额检查在「接受事务」之内，且有租户行锁', () => {
    /**
     * ── 这里的设计被推翻过，说明清楚（第十四轮）──
     *
     *   早期要求"配额检查在事务外"，理由是 `assertResourceQuota` 会另开
     *   `withTenant`，放进事务会占两条连接。
     *
     *   但那个理由只考虑了**连接数**，没考虑**正确性**：
     *     · 事务外读到的"已用席位"是快照
     *     · 两张**不同**邀请并发接受时，各自都看到"还有一个空位"
     *       → 都写入成员 → **席位超卖**
     *
     *   而 `FOR UPDATE` 只锁了**邀请行**，能串行化"同一张邀请的重复提交"，
     *   挡不住"不同邀请并发"。
     *
     *   修法：
     *     1. `assertResourceQuota` 增加可选 `tx` 参数（不再另开事务）
     *     2. 接受事务里先锁 **tenants 行**，让同租户的成员变更串行
     *     3. 席位校验移到锁**之内**
     *
     *   于是不再有"两条连接"的问题，同时消除超卖。
     */
    const quotaIdx = code.indexOf("assertResourceQuota(invitation.tenantId, 'seats', 1");
    const inviteLockIdx = code.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 在源码文本里搜索 Prisma 模板 SQL 片段，`${...}` 必须是字面量。
      'SELECT id FROM invitations WHERE id = ${invitation.id} FOR UPDATE',
    );
    const tenantLockIdx = code.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 同上，按源码字面量匹配。
      'SELECT id FROM tenants WHERE id = ${invitation.tenantId} FOR UPDATE',
    );

    expect(quotaIdx).toBeGreaterThan(0);
    expect(inviteLockIdx).toBeGreaterThan(0);
    expect(tenantLockIdx, '必须锁租户行，否则不同邀请并发会超卖').toBeGreaterThan(0);

    // 三者的相对顺序：事务开始 → 锁租户 → 锁邀请 → 席位校验
    expect(tenantLockIdx, '租户锁应在邀请锁之前').toBeLessThan(inviteLockIdx);
    expect(inviteLockIdx, '席位校验应在两把锁之后').toBeLessThan(quotaIdx);
  });

  it('席位校验传入事务（不另开连接）', () => {
    // 传 tx 是"消除嵌套事务"的关键，同时也是"读一致快照"的前提
    expect(code).toMatch(
      /assertResourceQuota\(invitation\.tenantId, 'seats', 1, new Date\(\), tx\)/,
    );
  });

  it('租户停用时拒绝接受邀请', () => {
    // 租户被停用（欠费/违规）后，之前发出的邀请不该还能加入
    expect(routes).toMatch(/invitation\.tenant\.status !== 'ACTIVE'/);
  });
});
