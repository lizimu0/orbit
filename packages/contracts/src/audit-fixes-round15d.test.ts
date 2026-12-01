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

/**
 * 取一个函数/循环的**完整函数体**（按大括号配平）。
 *
 * ⚠️ 不要用 `slice(idx, idx + N)`：固定字符窗口会在函数变长时
 *   把关键行切到窗口外，断言变成"与实现无关的常失败"。
 */
function functionBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start < 0) return '';
  const braceStart = source.indexOf('{', start);
  if (braceStart < 0) return '';

  let depth = 0;
  let state: 'code' | 'single' | 'double' | 'backtick' = 'code';
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    if (state === 'code') {
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === '`') state = 'backtick';
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    } else if (state === 'single') {
      if (ch === '\\') i += 1;
      else if (ch === "'") state = 'code';
    } else if (state === 'double') {
      if (ch === '\\') i += 1;
      else if (ch === '"') state = 'code';
    } else if (state === 'backtick') {
      if (ch === '\\') i += 1;
      else if (ch === '`') state = 'code';
    }
  }
  return source.slice(start);
}

// ---------------------------------------------------------------------------
// P1-1 清理不能用手里的快照决定保留期
// ---------------------------------------------------------------------------

describe('P1-1 保留期清理必须重读当前档位', () => {
  const retention = stripComments(read('packages/db/src/retention.ts'));

  it('循环内重读订阅，而不是直接用开头 findMany 的快照', () => {
    /**
     * `subscriptions` 是开头一次性读出的快照。清理逐租户执行，
     * 期间用户可能升级（FREE 7 天 → PRO 90 天）。
     * 用快照算 cutoff = 按错误保留期删数据，且删了就不可逆。
     *
     * ⚠️ 第六轮后重读抽到了 `readLocked()`，并且**加行锁**（FOR UPDATE）——
     *   只重读不加锁仍是 TOCTOU：读与删之间升级照样能提交。
     *
     * 这里不用 functionBody 取块：SQL 写在模板字符串里，
     * 配平算法会把反引号内容当字符串而提前结束。
     */
    const idx = retention.indexOf('async function readLocked');
    expect(idx).toBeGreaterThan(0);
    const block = retention.slice(idx, idx + 600);
    expect(block).toMatch(/FOR UPDATE/);
    expect(block).toMatch(/subscription\.findUnique/);
  });

  it('cutoff 用的是重读后的档位（不是快照的）', () => {
    const block = functionBody(retention, 'for (const candidate of candidates)');
    // current 必须在 days/cutoff 计算之前定义
    const currentIdx = block.indexOf('const current = await readLocked');
    const daysIdx = block.indexOf('const days = retentionDays');
    expect(currentIdx).toBeGreaterThanOrEqual(0);
    expect(daysIdx).toBeGreaterThan(currentIdx);
    expect(block).toMatch(
      /retentionDays\(limitsByTier\.get\(current\.planTier\), current\.planTier\)/,
    );
  });

  it('保护窗口也基于重读值判断', () => {
    const block = functionBody(retention, 'for (const candidate of candidates)');
    expect(block).toMatch(
      /inDowngradeGrace\(current\.planTier, current\.downgradedAt, graceSince\)/,
    );
  });

  it('期间被删除的订阅跳过（不能对着不存在的行删数据）', () => {
    expect(retention).toMatch(/'gone'/);
  });
});

// ---------------------------------------------------------------------------
// P1-2 认领判据是"锁已过期"，不是"开始时间够早"
// ---------------------------------------------------------------------------

describe('P1-2 重投认领改用 owner 标记', () => {
  const constants = stripComments(read('packages/config/src/constants.ts'));
  const agentRun = stripComments(read('apps/worker/src/processors/agent-run.ts'));

  it('旧时间常量被标记 deprecated（避免后人又拿它做判据）', () => {
    /**
     * 这个参数前后改了三版（10 分钟 / 2 倍锁租期 / 锁租期 + 检测周期），
     * 每一版都在"赌重投足够晚"。第六轮终于确认：**时间判据本身不可靠**。
     * 常量保留只为诊断日志，必须明确标注 deprecated，
     * 否则下一个人会看到"有这个常量"就又拿它做阈值。
     *
     * ⚠️ 必须读**原文**：`@deprecated` 写在注释里，
     *    `stripComments` 会把它剥掉（本文件其它断言用的是已剥版本）。
     */
    const rawConstants = read('packages/config/src/constants.ts');
    expect(rawConstants).toMatch(/@deprecated/);
    expect(constants).toMatch(/AGENT_RUN_STALE_AFTER_MS = AGENT_RUN_LOCK_DURATION_MS/);
  });

  it('agent-run 不再用时间判据，改用 owner 标记', () => {
    /**
     * ⚠️ 第六轮：阈值常量保留（作为诊断日志），但**不再是认领判据**。
     *   根因是时间判据本身不可靠 —— BullMQ 的锁在 processor 执行前就持有，
     *   而 startedAt 是首次写库时才写，两者错位几百毫秒到数秒。
     *   缩时实验证实：锁过期触发重投时，按 startedAt 算出的接管时刻总落后。
     */
    expect(agentRun).toMatch(/claimedByJobId/);
    expect(agentRun).not.toMatch(/Date\.now\(\) - AGENT_RUN_STALE_AFTER_MS/);
    // 常量仍在（供日志诊断），只是不参与判定
    expect(constants).toMatch(/AGENT_RUN_LOCK_DURATION_MS = 120_000/);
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
    /**
     * ⚠️ 第六轮：预扣已从"事务内惰性 ensureHold"挪到"事务外只读预检"，
     *   所以这里改在 precheck 之后的 holdQuota 调用点断言。
     */
    const idx = approval.indexOf('if (precheck.needsHold)');
    expect(idx).toBeGreaterThan(0);
    const fn = approval.slice(idx, idx + 500);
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
  const jwt = stripComments(read('apps/api/src/lib/jwt.ts'));

  it('优先用毫秒级 issuedAtMs，而不是秒级 iat', () => {
    /**
     * JWT 的 `iat` 只到秒，同一秒内"改密前 0.3s 签发"与"改密后 0.6s 签发"
     * 完全无法区分 —— 旧链接会被放行。
     *
     * ⚠️ 第六轮修复：签发时额外写毫秒级 `ts` 声明（受签名保护），
     *   校验时优先用它做严格比较。
     */
    expect(jwt).toMatch(/ts: issuedAtMs/);
    expect(jwt).toMatch(/issuedAtMs/);
    expect(service).toMatch(/claims\.issuedAtMs < user\.passwordChangedAt\.getTime\(\)/);
  });

  it('旧 token（无 ts）退回秒级比较，并说明这是已知妥协', () => {
    expect(service).toMatch(/hasMillisecondPrecision/);
    expect(service).toMatch(/issuedSecond < changedSecond/);
    // ⚠️ "精度妥协"写在注释里，stripComments 会剥掉 → 读原文
    const rawService = read('apps/api/src/modules/auth/service.ts');
    expect(rawService).toMatch(/精度妥协/);
  });

  it('不再有 "changedMs - 1000" 这种放宽写法', () => {
    const fn = functionBody(service, 'export async function resetPassword');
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
    // consumeResponseLine 用返回值表达"跳过本行"（等价于 continue）
    expect(block).toMatch(/return 'next'/);
  });

  it('greeting 阶段也累积多行 banner', () => {
    const idx = mail.indexOf("phase === 'greeting'");
    const block = mail.slice(idx - 200, idx + 200);
    expect(block).toMatch(/ehloBuffer \+=/);
  });
});
