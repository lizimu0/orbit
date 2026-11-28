import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P1 前四项（按危险程度优先）的防回归测试。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('P1-1: 成员管理纵向越权', () => {
  const routes = read('apps/api/src/modules/members/routes.ts');

  it('PATCH 校验目标角色不高于自己', () => {
    /**
     * 早期只拦「授予 OWNER」，不拦「降级 OWNER」：
     * ADMIN 可以把 OWNER 降为 VIEWER → 租户被低权限者夺权。
     */
    expect(routes).toMatch(
      /roleRank\(target\.role as MembershipRoleName\) >= roleRank\(actorRole\)/,
    );
  });

  it('DELETE 也读 actorRole 并校验', () => {
    /**
     * DELETE 早期完全不读 request.tenantRole —— 任何 ADMIN 都能移除 OWNER。
     */
    expect(routes).toMatch(/const actorRole = request\.tenantRole \?\? 'MEMBER'/);
    // DELETE handler 里也必须有 roleRank 校验
    const delIdx = routes.indexOf('router.delete(');
    const block = routes.slice(delIdx, delIdx + 3000);
    expect(block).toMatch(
      /roleRank\(target\.role as MembershipRoleName\) >= roleRank\(actorRole\)/,
    );
  });
});

describe('P1-3: 价格查询不能嵌套事务', () => {
  const pricing = read('packages/db/src/usage-pricing.ts');

  it('queryPrice 优先复用传入的 tx', () => {
    /**
     * 早期无条件 withBypass → 在已打开的事务里再开一条连接。
     * 并发达连接池上限时互相等待 → 死锁到 P2028 超时。
     */
    expect(pricing).toMatch(/async function queryPrice/);
    expect(pricing).toMatch(/tx\?: TenantTx/);
    expect(pricing).toMatch(/tx\s*\?\s*await run\(tx as never\)/);
  });

  it('recordUsage 把当前 tx 传给 lookupPrice', () => {
    const idx = pricing.indexOf('pricing = await lookupPrice(');
    const block = pricing.slice(idx, idx + 400);
    expect(block).toMatch(/\btx,/);
  });

  it('缓存键不含分钟桶', () => {
    /**
     * 早期 key 里编了 `Math.floor(at/60000)` → 每 60 秒必然未命中，
     * 缓存形同只有 1 分钟寿命，加剧了上面的连接压力。
     */
    expect(pricing).not.toMatch(/Math\.floor\(at\.getTime\(\) \/ 60_000\)/);
  });
});

describe('P1-5: Refresh Token 轮换必须原子抢占', () => {
  const service = read('apps/api/src/modules/auth/service.ts');

  it('用带条件的 updateMany 而不是裸 update', () => {
    /**
     * `update({ where: { id } })` 没有「还没被撤销」条件：
     * 并发使用同一 refresh token 时两个请求都通过检查、各自签发新令牌 ——
     * 重放检测完全失效。
     */
    const idx = service.indexOf('const claimed = await tx.session.updateMany');
    expect(idx, '必须是 updateMany 原子抢占').toBeGreaterThan(0);
    /**
     * 第十二轮把抢占移进 `$transaction`，所以调用变成 `tx.session.updateMany`。
     * 断言用的是"带条件 + 看影响行数"这个语义，不绑定在哪个 client 上。
     */
    const block = service.slice(idx, idx + 2500);
    expect(block).toMatch(/revokedAt: null/);
    expect(block).toMatch(/expiresAt: \{ gt: new Date\(\) \}/);
    expect(block).toMatch(/claimed\.count !== 1/);
    // 不能是裸 update（那正是原始缺陷）
    expect(block).not.toMatch(/\.session\.update\(\{/);
  });

  it('登录失败必须记审计', () => {
    /**
     * `recordLoginFailureAudit` 早期只有定义、零调用点 ——
     * 暴力破解在审计里完全看不到。
     */
    const authRoutes = read('apps/api/src/modules/auth/routes.ts');
    expect(authRoutes).toMatch(/recordLoginFailureAudit\(/);
    // 无租户归属时落到平台审计（audit_logs.tenant_id 是 NOT NULL）
    expect(authRoutes).toMatch(/platformAuditLog\.create/);
  });
});

describe('P1-10: HTML 解析不能有回溯正则', () => {
  const parsers = read('packages/rag/src/parsers.ts');

  it('丢弃整块标签用线性扫描器', () => {
    /**
     * `<tag>[\s\S]*?</tag>` 在未闭合输入上是二次方：
     * 实测 71 KB 嵌套 style → 209ms，60 KB 混合未闭合 → 256ms。
     * 放大到 MB 级可卡死单线程 Worker（5 条队列全部停摆）。
     */
    expect(parsers).toMatch(/function dropTagBlocks/);
    expect(parsers).toMatch(/dropTagBlocks\(html, tag\)/);
    // 不能再用带回溯的整块正则
    expect(parsers).not.toMatch(/new RegExp\(`<\$\{tag\}\\\\b\[\^>\]\*>\[\\\\s\\\\S\]\*\?/);
  });

  it('标题/列表正则用 [^<]* 而非 [\\s\\S]*?', () => {
    // 去掉注释行再断言：注释里会引用旧写法（解释为什么改），会误报
    const code = parsers
      .split('\n')
      .filter((l) => {
        const t = l.trim();
        return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
      })
      .join('\n');

    expect(code.includes('[^<]*)')).toBe(true);
    // 不应再有带惰性量词的标题/列表正则
    expect(code).not.toMatch(/<h\(\[1-6\]\)\[\^>\]\*>\(\[\\s\\S\]\*\?\)/);
  });
});

describe('P1-10: LIKE 通配符必须转义', () => {
  it('有 escapeLikePattern 且 extractKeywords 在返回前调用', () => {
    /**
     * 不转义时 `%%` 会命中全库所有分块，`50%` 变成"任意内容"，
     * `rate_limit` 会把 rateXlimit 也匹配进来。
     */
    const sql = read('packages/rag/src/sql.ts');
    expect(sql).toMatch(/export function escapeLikePattern/);
    // 转义实现里必须处理反斜杠、百分号、下划线三类
    const idx = sql.indexOf('export function escapeLikePattern');
    const block = sql.slice(idx, idx + 300);
    expect(block).toMatch(/\\\\/);
    expect(block).toMatch(/%/);
    expect(block).toMatch(/_/);
    // 返回值必须经过转义
    expect(sql).toMatch(/\.map\(escapeLikePattern\)/);
  });
});
