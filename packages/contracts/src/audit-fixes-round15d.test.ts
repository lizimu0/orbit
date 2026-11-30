import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十五轮复审 3：4 个 P1 + 1 个 P2。
 *
 * 这批里 **4 条是对我前两轮修复的再纠正**，而且都不是"实现写错"，
 * 而是"判据选错了维度"：
 *
 *   · P1-1 用事务开头的**快照**算保留期 → 快照过期就按错误档位删数据
 *   · P1-2 用"开始时间够早"判遗弃 → 而重投的必要条件是**锁已过期**
 *   · P1-3 续跑复用了"新建 run"的额度检查 → 凭空扣运行名额
 *   · P1-4 容差方向反了 → 让"早于改密时刻"的旧链接漏过
 *
 * 教训写在这里：把"看起来合理的近似"当成判据，比不修更危险 ——
 * 因为它带着"已修复"的注释，让下一个人不再复查这段逻辑。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');

function stripComments(source: string): string {
  let out = '';
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'backtick' = 'code';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (ch === '\n') {
      if (state === 'line') state = 'code';
      out += ch;
      continue;
    }
    switch (state) {
      case 'code':
        if (ch === '/' && next === '/') {
          state = 'line';
          out += '  ';
          i += 1;
        } else if (ch === '/' && next === '*') {
          state = 'block';
          out += '  ';
          i += 1;
        } else {
          if (ch === "'") state = 'single';
          else if (ch === '"') state = 'double';
          else if (ch === '`') state = 'backtick';
          out += ch;
        }
        break;
      case 'line':
        out += ' ';
        break;
      case 'block':
        if (ch === '*' && next === '/') {
          state = 'code';
          out += '  ';
          i += 1;
        } else out += ' ';
        break;
      case 'single':
        out += ch;
        if (ch === '\\' && next !== '') {
          out += next;
          i += 1;
        } else if (ch === "'") state = 'code';
        break;
      case 'double':
        out += ch;
        if (ch === '\\' && next !== '') {
          out += next;
          i += 1;
        } else if (ch === '"') state = 'code';
        break;
      case 'backtick':
        out += ch;
        if (ch === '\\' && next !== '') {
          out += next;
          i += 1;
        } else if (ch === '`') state = 'code';
        break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// P1-1 清理不能用手里的快照决定保留期
// ---------------------------------------------------------------------------

describe('P1-1 保留期清理必须重读当前档位', () => {
  const retention = stripComments(read('packages/db/src/retention.ts'));

  it('循环内重读订阅，而不是直接用开头 findMany 的快照', () => {
    /**
     * `subscriptions` 是事务开头一次性读出的快照。清理逐租户执行，
     * 期间用户可能升级（FREE 7 天 → PRO 90 天）。
     * 用快照算 cutoff = 按错误保留期删数据，且删了就不可逆。
     */
    const loopIdx = retention.indexOf('for (const candidate of subscriptions)');
    const block = retention.slice(loopIdx, loopIdx + 1200);
    expect(block).toMatch(/tx\.subscription\.findUnique\(/);
    expect(block).toMatch(/select: \{ planTier: true, downgradedAt: true \}/);
  });

  it('cutoff 用的是重读后的档位（不是快照的）', () => {
    const loopIdx = retention.indexOf('for (const candidate of subscriptions)');
    const block = retention.slice(loopIdx, loopIdx + 2000);
    // current 必须在 days/cutoff 计算之前定义
    const currentIdx = block.indexOf('const current = await tx.subscription.findUnique');
    const daysIdx = block.indexOf('const days = retentionDays');
    expect(currentIdx).toBeGreaterThanOrEqual(0);
    expect(daysIdx).toBeGreaterThan(currentIdx);
    expect(block).toMatch(
      /retentionDays\(limitsByTier\.get\(current\.planTier\), current\.planTier\)/,
    );
  });

  it('保护窗口也基于重读值判断', () => {
    const loopIdx = retention.indexOf('for (const candidate of subscriptions)');
    const block = retention.slice(loopIdx, loopIdx + 1500);
    expect(block).toMatch(
      /inDowngradeGrace\(current\.planTier, current\.downgradedAt, graceSince\)/,
    );
  });

  it('期间被删除的订阅跳过（不能对着不存在的行删数据）', () => {
    expect(retention).toMatch(/if \(!current\) continue;/);
  });
});

// ---------------------------------------------------------------------------
// P1-2 认领判据是"锁已过期"，不是"开始时间够早"
// ---------------------------------------------------------------------------

describe('P1-2 重投认领阈值必须等于锁租期', () => {
  const constants = stripComments(read('packages/config/src/constants.ts'));
  const agentRun = stripComments(read('apps/worker/src/processors/agent-run.ts'));

  it('阈值不加任何余量', () => {
    /**
     * 重投的**必要条件**是锁已过期 → `startedAt + lockDuration <= now`
     * 在重投到达时必然成立。前两版分别用 10 分钟 / 4 分钟 / 3 分钟，
     * 都在"赌重投足够晚"，结果合法重投被自己挡住。
     */
    expect(constants).toMatch(/AGENT_RUN_STALE_AFTER_MS = AGENT_RUN_LOCK_DURATION_MS;/);
    expect(constants).not.toMatch(/AGENT_RUN_STALE_AFTER_MS = AGENT_RUN_LOCK_DURATION_MS \*/);
    expect(constants).not.toMatch(/AGENT_RUN_STALE_AFTER_MS = \d+_?\d*;/);
  });

  it('agent-run 用该常量做 startedAt 判据', () => {
    expect(agentRun).toMatch(/Date\.now\(\) - AGENT_RUN_STALE_AFTER_MS/);
  });
});

// ---------------------------------------------------------------------------
// P1-3 续跑不得占用运行次数
// ---------------------------------------------------------------------------

describe('P1-3 续跑预扣不得检查 runsPerMonth', () => {
  const quota = stripComments(read('apps/api/src/lib/quota.ts'));
  const hold = stripComments(read('apps/api/src/lib/quota-hold.ts'));
  const approval = stripComments(read('apps/api/src/modules/agents/approval-routes.ts'));

  it('assertQuota 支持关闭运行次数检查', () => {
    expect(quota).toMatch(/checkRunCount\?: boolean/);
    // 条件必须真的包住那段检查
    const idx = quota.indexOf('snapshot.runsUsed >= snapshot.limits.runsPerMonth');
    const before = quota.slice(Math.max(0, idx - 200), idx);
    expect(before).toMatch(/checkRunCount &&/);
  });

  it('holdQuota 透传该选项', () => {
    expect(hold).toMatch(/options: AssertQuotaOptions/);
    expect(hold).toMatch(/checkRunCount/);
    expect(hold).toMatch(
      /assertQuota\(tenantId, tokens, now, \{ heldTokens: held, checkRunCount \}\)/,
    );
  });

  it('审批续跑显式传 checkRunCount: false', () => {
    const idx = approval.indexOf('const ensureHold');
    const fn = approval.slice(idx, idx + 700);
    expect(fn).toMatch(/checkRunCount: false/);
  });

  it('新建 run 的路径保持默认（仍然检查次数）', () => {
    const routes = stripComments(read('apps/api/src/modules/agents/routes.ts'));
    expect(routes).toMatch(/holdQuota\(tenantId, estimatedTokens\)/);
    // 不能顺手把新建路径也关掉
    expect(routes).not.toMatch(/checkRunCount: false/);
  });
});

// ---------------------------------------------------------------------------
// P1-4 容差方向必须对
// ---------------------------------------------------------------------------

describe('P1-4 重置链接的有效性判据不能放宽', () => {
  const service = stripComments(read('apps/api/src/modules/auth/service.ts'));

  it('容差通过向下取整到秒实现，而不是把阈值往后挪', () => {
    /**
     * 上一版 `issuedMs < changedMs - 1000` 留了 1 秒放行窗口：
     * 改密前 0.5 秒签发的链接（本该失效）依然通过。
     *
     * 正确做法：把两边都向下取整到秒再比较。
     *   · 同一秒内  → 秒数相同 → 通过（合法的新链接）
     *   · 更早的秒  → 拒绝（旧链接）
     * 任何"早于改密时刻"的链接都不会被容差漏过。
     */
    expect(service).toMatch(/Math\.floor\(claims\.issuedAt\.getTime\(\) \/ 1000\)/);
    expect(service).toMatch(/Math\.floor\(user\.passwordChangedAt\.getTime\(\) \/ 1000\)/);
    expect(service).toMatch(/issuedSecond < changedSecond/);
  });

  it('不再有 "changedMs - 1000" 这种放宽写法', () => {
    const idx = service.indexOf('export async function resetPassword');
    const fn = service.slice(idx, idx + 3000);
    expect(fn).not.toMatch(/changedMs - 1000/);
  });
});

// ---------------------------------------------------------------------------
// P2-1 多行 SMTP 响应不能提前推进状态机
// ---------------------------------------------------------------------------

describe('P2-1 多行 SMTP 响应的续行必须在所有阶段生效', () => {
  const mail = stripComments(read('apps/api/src/lib/mail.ts'));

  it('续行判定在阶段分派之前', () => {
    /**
     * 上一版只在 ehlo 阶段拼接续行，其他阶段逐行推进。
     * 服务端发 `220-foo\r\n220 bar` 时，第一行就推进到 ehlo 并发出 EHLO，
     * 第二行被当成 EHLO 的响应 → 状态机整体错位一格。
     * 多数服务端只发单行 220 所以本地正常，多行 banner 的网关会静默失败。
     */
    const idx = mail.indexOf("const isContinuation = line.length >= 4 && line[3] === '-'");
    const advanceIdx = mail.indexOf('advance();', idx);
    expect(idx).toBeGreaterThan(0);
    expect(advanceIdx).toBeGreaterThan(idx);
  });

  it('续行在非 EHLO 阶段也不推进状态', () => {
    expect(mail).toMatch(/else if \(isContinuation\) \{/);
    // 且必须带 continue
    const idx = mail.indexOf('} else if (isContinuation) {');
    const block = mail.slice(idx, idx + 200);
    expect(block).toMatch(/continue;/);
  });

  it('greeting 阶段也累积多行 banner', () => {
    const idx = mail.indexOf("phase === 'greeting'");
    const block = mail.slice(idx - 200, idx + 200);
    expect(block).toMatch(/ehloBuffer \+=/);
  });
});
