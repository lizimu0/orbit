import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十五轮复审 2：5 个 P1。
 *
 * ⚠️ 这一批**全部是上一轮修复引入或未覆盖的盲点**，
 *   其中 3 条直接来自"修 P1 时没想全"：
 *     · P1-1 保护窗口没区分档位 → 误伤刚升级的租户
 *     · P1-2 接管窗口写死 10 分钟，比真实锁租期(2min)大 5 倍 → 合法重投被挡
 *     · P1-3 预扣无条件执行 → reject / 审批即终点也扣额度
 *
 * 这类"补丁自己带新缺陷"只有靠**同时断言语义与位置**才能防住，
 * 所以下面的断言尽量不只看"有没有某个词"，而看"它在哪个分支里"。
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
 * 取一个函数/方法的**完整函数体**（按大括号配平）。
 *
 * ⚠️ 不要用 `slice(idx, idx + N)`：固定字符窗口会在函数变长时
 *   把关键行切到窗口外，断言变成"与实现无关的常失败"。
 *   本轮就踩到过 —— 新增一段注释后三条断言语义性地失败了。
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
    const next = source[i + 1] ?? '';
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
    void next;
  }
  return source.slice(start);
}

// ---------------------------------------------------------------------------
// P1-1 保护窗口误伤刚升级租户
// ---------------------------------------------------------------------------

describe('P1-1 降级保护窗口必须只在档位仍是 FREE 时生效', () => {
  const retention = stripComments(read('packages/db/src/retention.ts'));
  const lifecycle = stripComments(read('packages/db/src/subscription-lifecycle.ts'));
  const admin = stripComments(read('apps/api/src/modules/admin/routes.ts'));

  it('判定函数同时检查档位，不能只看 downgradedAt', () => {
    /**
     * 上一版只判 `downgradedAt > graceSince`。而 `downgradedAt`
     * **永远不会被清空** —— 降级后 7 天又升级回 PRO 的租户，
     * 该字段仍指向那次降级，判断彻底失真。
     */
    expect(retention).toMatch(/inDowngradeGrace/);
    const idx = retention.indexOf('function inDowngradeGrace');
    const fn = retention.slice(idx, idx + 400);
    expect(fn).toMatch(/planTier !== 'FREE'/);
    expect(fn).toMatch(/return false/);
    expect(fn).toMatch(/downgradedAt > graceSince/);
  });

  it('清理循环调用该函数而不是内联比较时间', () => {
    // ⚠️ 第六轮重构后：候选清单变量为 candidates，逐租户处理在 withBypass 闭包里
    const block = functionBody(retention, 'for (const candidate of candidates)');
    expect(block.length).toBeGreaterThan(0);
    expect(block).toMatch(/inDowngradeGrace\(/);
    // 反面：内联的 `downgradedAt > graceSince` 不带档位判断
    expect(block).not.toMatch(/if \(candidate\.downgradedAt &&/);
  });

  it('运营改套餐升级时清空 downgradedAt', () => {
    /**
     * 双保险：即使 retention 那边漏判档位，升级时把痕迹清掉也不会误伤。
     */
    expect(admin).toMatch(/upgradedFromFree/);
    expect(admin).toMatch(/downgradedAt: null/);
  });

  it('降级时仍然写入 downgradedAt（上一轮的修复不能被丢掉）', () => {
    expect(lifecycle).toMatch(/downgradedAt:\s*now/);
  });
});

// ---------------------------------------------------------------------------
// P1-2 接管窗口必须基于真实锁租期
// ---------------------------------------------------------------------------

describe('P1-2 接管窗口必须与 lockDuration 同源', () => {
  const agentRun = stripComments(read('apps/worker/src/processors/agent-run.ts'));
  const main = stripComments(read('apps/worker/src/main.ts'));
  const constants = stripComments(read('packages/config/src/constants.ts'));

  it('阈值来自共享常量，不能写死分钟数', () => {
    /**
     * 第一版写死 10 分钟，而 agent-run 的 lockDuration 实际是 120 秒。
     * BullMQ 在锁过期 + 一次 stalled 检测后（约 2~3 分钟）就重投，
     * 此时 startedAt 才过 3 分钟 → 认领失败 → run 永久停在 RUNNING。
     * 这个"修 P1-6 的补丁"自己又造了一条卡死路径。
     */
    expect(agentRun).toMatch(/AGENT_RUN_STALE_AFTER_MS/);
    expect(agentRun).not.toMatch(/STALE_RUNNING_MS = 10 \* 60 \* 1000/);
  });

  it('窗口 = 锁租期本身（锁过期才可能重投）', () => {
    /**
     * 这个参数我改了三版，最终结论是**不能加任何余量**：
     *   1. 写死 10 分钟 → 真实重投在 2~3 分钟，全被挡住
     *   2. 2 倍锁租期（4 分钟）→ 3 分钟的重投仍接不住
     *   3. lockDuration + 2×stalledInterval（3 分钟）→ 边界仍在赌
     *
     * BullMQ 重投的**必要条件是锁已过期**，所以
     * `startedAt + lockDuration <= now` 在重投到达时必然成立。
     * 用它做判据既不过严也不过松；加余量只会让"刚好过期就重投"落空。
     */
    expect(constants).toMatch(/AGENT_RUN_LOCK_DURATION_MS = 120_000/);
    expect(constants).toMatch(/AGENT_RUN_STALE_AFTER_MS = AGENT_RUN_LOCK_DURATION_MS;/);
  });

  it('Worker 的 lockDuration 也用同一常量（不能两处各写一个数）', () => {
    const idx = main.indexOf('new Worker<AgentRunJob>');
    const block = main.slice(idx, idx + 400);
    expect(block).toMatch(/lockDuration: AGENT_RUN_LOCK_DURATION_MS/);
    expect(block).not.toMatch(/lockDuration: 120_000/);
  });

  it('仍然不无条件认领 RUNNING（P1-6 的另一半不能丢）', () => {
    /**
     * ⚠️ 第六轮后判据改为 owner 标记（claimedByJobId），不再用 startedAt：
     *   BullMQ 的锁在 processor 执行前就持有，而 startedAt 是首次写库时才写，
     *   两者错位使任何时间阈值都无法同时"接住重投"和"不误抢活 job"。
     */
    const idx = agentRun.indexOf('tx.run.updateMany(');
    const block = agentRun.slice(idx, idx + 900);
    expect(block).toMatch(/status: \{ in: \['QUEUED', 'RUNNING'\] \}/);
    expect(block).toMatch(/claimedByJobId: null/);
    expect(block).toMatch(/claimedByJobId: job\.id/);
  });
});

// ---------------------------------------------------------------------------
// P1-3 预扣不能覆盖无需续跑的分支
// ---------------------------------------------------------------------------

describe('P1-3 审批预扣只在真正续跑时发生', () => {
  const approval = stripComments(read('apps/api/src/modules/agents/approval-routes.ts'));

  it('只读预检决定是否预扣（不再用惰性 ensureHold）', () => {
    /**
     * reject 与"审批即终点"都不产生 LLM 开销，不应预扣 2000 token。
     *
     * ⚠️ 第六轮复审：预扣从"事务内惰性调用"挪到"事务外只读预检"——
     *   事务内调 holdQuota 会申请第二条连接，与 FOR UPDATE 行锁互相等死。
     */
    expect(approval).toMatch(/const precheck = await withTenant/);
    expect(approval).toMatch(/precheck\.needsHold/);
    // 预检必须真的判断了"是否需要续跑"的三个条件
    const idx = approval.indexOf('const precheck = await withTenant');
    const block = approval.slice(idx, idx + 900);
    expect(block).toMatch(/status !== 'AWAITING_APPROVAL'/);
    expect(block).toMatch(/decision !== 'approve'/);
    expect(block).toMatch(/snap\?\.nextNodeId/);
  });

  it('预扣发生在写 QUEUED 之前（402 时状态不变）', () => {
    const precheckIdx = approval.indexOf('const precheck = await withTenant');
    const queuedIdx = approval.indexOf("status: 'QUEUED',");
    expect(precheckIdx).toBeGreaterThan(0);
    expect(queuedIdx).toBeGreaterThan(0);
    expect(precheckIdx).toBeLessThan(queuedIdx);
  });

  it('**事务内不再调用 holdQuota**（否则单连接池死锁）', () => {
    const txStart = approval.indexOf('const result = await withTenant(tenantId, async (tx)');
    const txEnd = approval.indexOf('await enqueueResume(', txStart);
    const txBody = approval.slice(txStart, txEnd > txStart ? txEnd : txStart + 9000);
    expect(txBody.length).toBeGreaterThan(0);
    expect(txBody).not.toMatch(/await holdQuota\(/);
    expect(txBody).not.toMatch(/ensureHold/);
  });

  it('事务内只断言"该有时真的有"', () => {
    expect(approval).toMatch(/if \(!approvalHold\) \{/);
    expect(approval).toMatch(/APPROVAL_STATE_CHANGED/);
  });

  it('reject 分支不触发预扣', () => {
    const rejectIdx = approval.indexOf("if (decision === 'reject')");
    const rejectBlock = approval.slice(rejectIdx, rejectIdx + 2000);
    expect(rejectIdx).toBeGreaterThan(0);
    expect(rejectBlock).not.toMatch(/holdQuota/);
  });

  it('未提交审批时释放（且兼容"根本没预扣"）', () => {
    expect(approval).toMatch(/if \(!approvalCommitted && held\) await held\.release\(\)/);
  });
});

// ---------------------------------------------------------------------------
// P1-4 重置校验与写入必须原子
// ---------------------------------------------------------------------------

describe('P1-4 重置密码的校验与消费必须原子', () => {
  const service = stripComments(read('apps/api/src/modules/auth/service.ts'));

  it('用条件 updateMany 做 compare-and-swap', () => {
    /**
     * 上一版：先校验 passwordChangedAt，再 hashPassword（argon2id，几十毫秒），
     * 最后才写入。两个并发请求带同一 token 都会通过校验，
     * 后写的覆盖前写的 —— 一次性完全失效，攻击者可与用户"各设一次密码"。
     /**
     * ⚠️ **取到函数结尾，不用固定字符窗口。**
     *   用 `slice(idx, idx + 3000)` 时，函数一旦变长（本轮新增了
     *   「容差方向」那一段注释和逻辑）就会把关键行切到窗口之外，
     *   断言变成"永远失败"，而与实现正确性无关 —— 这种脆弱断言
     *   会让人怀疑实现，实际是断言本身的问题。
     */
    const fn = functionBody(service, 'export async function resetPassword');
    // ⚠️ 第六轮：CAS 移入 $transaction 内，用 tx.user.updateMany
    expect(fn).toMatch(/tx\.user\.updateMany\(/);
    expect(fn).toMatch(/passwordChangedAt: expectedChangedAt/);
    // 反面：无条件 update({ where: { id } })
    expect(fn).not.toMatch(/\.user\.update\(\{\s*where: \{ id: user\.id \}/);
  });

  it('命中 0 行说明已被消费 → 拒绝且不改密码', () => {
    const fn = functionBody(service, 'export async function resetPassword');
    // ⚠️ 第六轮改为返回布尔值（事务内不可 throw 后继续），外部据此抛错
    expect(fn).toMatch(/applied\.count !== 1\) return false/);
    expect(fn).toMatch(/reset_token_consumed/);
  });

  it('CAS 条件用的是校验时读到的那个值', () => {
    const fn = functionBody(service, 'export async function resetPassword');
    expect(fn).toMatch(/const expectedChangedAt = user\.passwordChangedAt/);
  });
});

// ---------------------------------------------------------------------------
// P1-5 邮件发送器必须支持 TLS
// ---------------------------------------------------------------------------

describe('P1-5 SMTP 发送器必须支持 TLS，不得默认明文', () => {
  const mail = stripComments(read('apps/api/src/lib/mail.ts'));
  const env = stripComments(read('packages/config/src/env.ts'));

  it('支持隐式 TLS（465）与 STARTTLS 升级', () => {
    /**
     * 早期只有 `connect()` —— 明文 TCP。
     * `AUTH LOGIN` 的用户名/密码是 base64（不是加密），正文含重置链接，
     * 全程明文过网 = 凭据直接泄露。
     */
    expect(mail).toMatch(/tlsConnect/);
    expect(mail).toMatch(/STARTTLS/);
    expect(mail).toMatch(/secureConnect/);
  });

  it('非回环地址在无 TLS 时拒绝发送（而不是降级为明文）', () => {
    expect(mail).toMatch(/assertSafeTransport/);
    expect(mail).toMatch(/isLoopback/);
    expect(mail).toMatch(/拒绝以明文发送凭据/);
  });

  it('本地回环允许明文但打 warn（开发机没有证书是常态）', () => {
    expect(mail).toMatch(/仅限本地开发/);
  });

  it('证书校验保持默认（不能关 rejectUnauthorized）', () => {
    // 关掉它等于"加密但不认证"，中间人照样能冒充
    expect(mail).not.toMatch(/rejectUnauthorized:\s*false/);
  });

  it('SMTP_SECURE 进入环境校验', () => {
    expect(env).toMatch(/SMTP_SECURE/);
  });

  it('回环判定覆盖 localhost / 127.0.0.1 / ::1', () => {
    const idx = mail.indexOf('function isLoopback');
    const fn = mail.slice(idx, idx + 200);
    expect(fn).toMatch(/'localhost'/);
    expect(fn).toMatch(/'127\.0\.0\.1'/);
    expect(fn).toMatch(/'::1'/);
  });
});
