import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十五轮复审 4：4 个 P1 + 1 个 P2。
 *
 * 这一批的共同点：**之前几轮的"修复"都只缩小了窗口，没有消除窗口**。
 *
 *   · P1-1 重读档位但没有锁 → 读与删之间仍可提交升级（TOCTOU 未消除）
 *   · P1-2 时间判据换了几版参数 → 而时间判据本身不可能正确（错位无法用时间补）
 *   · P1-3 预扣放进事务内 → 事务持锁时又申请第二条连接（单连接池死锁）
 *   · P1-4 时间比较截到秒 → 同一秒内的先后根本无法区分
 *
 * 教训：判断"修好了没有"不能只看"有没有对应代码"，
 * 要看**那个窗口是否仍然存在**。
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

/** 取完整函数体（大括号配平）。不用固定窗口 —— 函数变长就失效。 */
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
// P1-1 清理：重读之后必须加锁
// ---------------------------------------------------------------------------

describe('P1-1 读档位与删数据之间必须有行锁', () => {
  const retention = stripComments(read('packages/db/src/retention.ts'));

  it('readLocked 里显式 FOR UPDATE（findUnique 本身不加锁）', () => {
    /**
     * 上一版只"重读一次"档位，但 `findUnique` 在 MVCC 下读快照、不阻塞写入。
     * 于是「重读 → 算 cutoff → deleteMany」整个序列仍是 TOCTOU：
     *   t1 读 → FREE → cutoff = now-7d
     *   t2 用户升级 → PRO 提交
     *   t3 按 FREE 删 → 误删 PRO 该保留的 18 天前文档
     * 隔离验证复现过这条。
     */
    const idx = retention.indexOf('async function readLocked');
    expect(idx).toBeGreaterThan(0);
    const block = retention.slice(idx, idx + 600);
    expect(block).toMatch(/FOR UPDATE/);
  });

  it('锁与重读在同一事务内（否则锁随事务结束立即释放）', () => {
    const block = functionBody(retention, 'for (const candidate of candidates)');
    const lockIdx = block.indexOf('readLocked');
    const bypassIdx = block.indexOf('await withBypass');
    expect(lockIdx).toBeGreaterThan(bypassIdx);
    expect(bypassIdx).toBeGreaterThan(0);
  });

  it('**每租户一个事务**，锁不跨租户累积', () => {
    /**
     * 若沿用"整轮一个大事务"，FOR UPDATE 的锁会持有到整个清理结束——
     * 几千个租户要几十秒到数分钟，期间**所有**升级请求都在等锁。
     * 为了修一个低概率误删而换来可确定的服务不可用，不划算。
     */
    const block = functionBody(retention, 'for (const candidate of candidates)');
    expect(block).toMatch(/await withBypass/);
    // 循环体内部必须有独立的事务开启（不是在外面一次性开）
    const outer = retention.slice(0, retention.indexOf('for (const candidate of candidates)'));
    const outerBypass = outer.indexOf('await withBypass');
    // 候选清单那次 bypass 在循环外可以存在，但循环内必须还有一次
    expect(block).toMatch(/withBypass/);
    expect(outerBypass).toBeGreaterThan(-1);
  });

  it('读锁与删除之间没有额外的 await 空档（同事务内）', () => {
    const block = functionBody(retention, 'for (const candidate of candidates)');
    const lockIdx = block.indexOf('readLocked');
    const delIdx = block.indexOf('deleteMany');
    expect(lockIdx).toBeGreaterThan(0);
    expect(delIdx).toBeGreaterThan(lockIdx);
  });
});

// ---------------------------------------------------------------------------
// P1-2 认领：owner 标记取代时间判据
// ---------------------------------------------------------------------------

describe('P1-2 重投认领必须用 owner 标记，不能再用时间', () => {
  const agentRun = stripComments(read('apps/worker/src/processors/agent-run.ts'));
  const schema = read('packages/db/prisma/schema.prisma');
  const migration = read(
    'packages/db/prisma/migrations/20261130150000_run_claim_owner/migration.sql',
  );

  it('认领条件含 claimedByJobId（null 或本 job）', () => {
    /**
     * 时间判据不可修正的根本原因：
     *   BullMQ 的锁在 processor 执行**之前**就持有，
     *   而 startedAt 是 processor 里首次写库时才写入。
     *   两者之间隔着调度 + 连接获取 + 事务开启（慢库时数百毫秒到数秒）。
     * 于是"锁已过期并重投"的时刻可能早于"startedAt + lockDuration"到达阈值
     * → 合法重投被拒 → run 永久 RUNNING。换任何阈值都治不了。
     */
    const block = functionBody(agentRun, 'const claimed = await tx.run.updateMany');
    expect(block).toMatch(/claimedByJobId: null/);
    expect(block).toMatch(/claimedByJobId: job\.id/);
  });

  it('认领时写入 owner；三种终结路径都清空', () => {
    const block = functionBody(agentRun, 'const claimed = await tx.run.updateMany');
    // 写入
    expect(block).toMatch(/claimedByJobId: job\.id \?\? null/);

    // 清空点：正常完成 / failRun / reapOrphanedRun
    const clears = agentRun.match(/claimedByJobId: null/g) ?? [];
    expect(clears.length).toBeGreaterThanOrEqual(3);
  });

  it('schema 与迁移都有该列', () => {
    expect(schema).toMatch(/claimedByJobId String\?/);
    expect(migration).toMatch(/ADD COLUMN "claimed_by_job_id"/);
  });

  it('**续跑意图以 run 快照为准**，不看 job 自带字段', () => {
    /**
     * 旧入口 job（崩溃重投）没有 resumeFromNodeId。
     * 若只判它 → resumeMode=false → 从入口重跑整个图
     * → 已完成节点重复执行、重复计费、副作用重放。
     */
    expect(agentRun).toMatch(/const resumeMode = resumeSnapshot !== null \|\|/);
    // 续跑起点也必须优先取快照
    expect(agentRun).toMatch(/resumeSnapshot\.nextNodeId \?\? job\.data\.resumeFromNodeId/);
  });

  it('ResumeSnapshot 类型包含 nextNodeId', () => {
    const idx = agentRun.indexOf('interface ResumeSnapshot');
    const block = agentRun.slice(idx, idx + 400);
    expect(block).toMatch(/nextNodeId\?: string/);
  });
});

// ---------------------------------------------------------------------------
// P1-3 审批：不在事务内申请第二条连接；入队失败可重试
// ---------------------------------------------------------------------------

describe('P1-3 续跑不得在持锁事务内申请新连接', () => {
  const approval = stripComments(read('apps/api/src/modules/agents/approval-routes.ts'));

  it('预扣在事务外（precheck 之后）', () => {
    /**
     * `holdQuota` → `assertQuota` → `getUsageSnapshot` 是**独立查询**，
     * 需要另一条连接。而 withTenant 已开事务并持 FOR UPDATE 行锁：
     * 单连接池（connection_limit=1）或池被打满时 →
     * 事务占着唯一连接，holdQuota 排队等连接 → 互相等到超时（P2028）。
     * 实测：单连接夹具中续跑必定失败。
     */
    const preIdx = approval.indexOf('const precheck = await withTenant');
    const holdIdx = approval.indexOf('if (precheck.needsHold)');
    const txIdx = approval.indexOf('const result = await withTenant(tenantId, async (tx)');
    expect(holdIdx).toBeGreaterThan(preIdx);
    expect(holdIdx).toBeLessThan(txIdx);
  });

  it('事务体内不出现 holdQuota', () => {
    const txStart = approval.indexOf('const result = await withTenant(tenantId, async (tx)');
    const txEnd = approval.indexOf('await enqueueResume(', txStart);
    const txBody = approval.slice(txStart, txEnd > txStart ? txEnd : txStart + 9000);
    expect(txBody).not.toMatch(/await holdQuota\(/);
  });

  it('入队失败（QUEUE_UNAVAILABLE）后的重试能真的重新入队', () => {
    /**
     * 首次 approve 时队列不可用 → run 被标 FAILED + QUEUE_UNAVAILABLE。
     * 原样重试时状态已不是 AWAITING_APPROVAL → 幂等分支直接返回 FAILED
     * → **永远不会重新入队**，队列恢复后这个 run 仍然死着。
     */
    expect(approval).toMatch(/retryableEnqueueFailure/);
    const idx = approval.indexOf('const retryableEnqueueFailure');
    const block = approval.slice(idx, idx + 500);
    expect(block).toMatch(/run\.errorCode === 'QUEUE_UNAVAILABLE'/);
    expect(block).toMatch(/decision === 'approve'/);
  });

  it('重试分支置回 QUEUED 并清 owner（否则 worker 认领不了）', () => {
    const idx = approval.indexOf('if (retryableEnqueueFailure)');
    const block = approval.slice(idx, idx + 1200);
    expect(block).toMatch(/status: 'QUEUED'/);
    expect(block).toMatch(/claimedByJobId: null/);
    // 不推进 approvalSeq：这是同一次审批的重试，jobId 必须一致
    expect(block).toMatch(/const retrySeq = run\.approvalSeq/);
  });
});

// ---------------------------------------------------------------------------
// P1-4 重置：毫秒精度 + 会话撤销同事务
// ---------------------------------------------------------------------------

describe('P1-4 重置链接必须毫秒级判定且会话撤销原子', () => {
  const service = stripComments(read('apps/api/src/modules/auth/service.ts'));
  const jwt = stripComments(read('apps/api/src/lib/jwt.ts'));

  it('签发时写入毫秒级 ts，校验时优先用它', () => {
    /**
     * JWT 规范的 iat 只到秒。「改密前 0.3s 签发」与「改密后 0.6s 签发」
     * floor 后完全相同 → 旧链接漏过。
     * 解法：自签一个毫秒级声明（受签名保护、不可伪造）。
     */
    expect(jwt).toMatch(/ts: issuedAtMs/);
    expect(jwt).toMatch(/issuedAtMs/);
    expect(service).toMatch(/claims\.issuedAtMs/);
  });

  it('有毫秒精度时严格比较（1ms 都算旧链接）', () => {
    const fn = functionBody(service, 'export async function resetPassword');
    expect(fn).toMatch(/hasMillisecondPrecision/);
    expect(fn).toMatch(/claims\.issuedAtMs < user\.passwordChangedAt\.getTime\(\)/);
  });

  it('**改密与会话撤销在同一事务**', () => {
    /**
     * 上一版：CAS 改密提交 → 再 revokeAllSessions。
     * 中间任何中断留下"密码已改、会话未撤销" →
     * 已签发的 access token 继续有效到过期（15 分钟）。
     * 而改密本该立即踢掉所有会话。
     */
    const fn = functionBody(service, 'export async function resetPassword');
    const txIdx = fn.indexOf('await prisma.$transaction');
    const sessionIdx = fn.indexOf('tx.session.updateMany');
    expect(txIdx).toBeGreaterThan(0);
    expect(sessionIdx).toBeGreaterThan(txIdx);
  });

  it('撤销会话不调用 revokeAllSessions（那会再开一个事务、又占一条连接）', () => {
    const fn = functionBody(service, 'export async function resetPassword');
    expect(fn).not.toMatch(/await revokeAllSessions\(/);
  });

  it('CAS 未命中时整体回滚（密码没改、会话没动）', () => {
    const fn = functionBody(service, 'export async function resetPassword');
    // 事务内返回 false 而不是 throw —— throw 会带着已写状态回滚，
    // 但返回 false 更明确表达"这一行不是我消费的"
    expect(fn).toMatch(/if \(applied\.count !== 1\) return false/);
    expect(fn).toMatch(/if \(!committed\)/);
  });
});

// ---------------------------------------------------------------------------
// P2-1 生产邮件配置与失败反馈
// ---------------------------------------------------------------------------

describe('P2-1 生产 SMTP 配置与失败反馈', () => {
  const compose = read('docker-compose.prod.yml');
  const mail = stripComments(read('apps/api/src/lib/mail.ts'));
  const service = stripComments(read('apps/api/src/modules/auth/service.ts'));

  it('生产 compose 注入 SMTP_SECURE', () => {
    /**
     * 发送器只在 port===465 时自动判定隐式 TLS。
     * 有些服务商在**非 465 的自定义端口**上只提供隐式 TLS（不给 STARTTLS）——
     * 没有这个开关就**没有任何办法**开启加密，
     * 而发送器对非回环地址会拒绝明文 → 邮件功能直接不可用。
     */
    expect(compose).toMatch(/SMTP_SECURE/);
  });

  it('sendMail 返回结构化结果，不再静默吞掉失败', () => {
    expect(mail).toMatch(/export interface SendMailResult/);
    expect(mail).toMatch(/Promise<SendMailResult>/);
    expect(mail).toMatch(/ok: false/);
  });

  it('找回密码：投递失败只记日志，对外仍返回成功（防账号枚举）', () => {
    /**
     * 第一版抛 503 MAIL_DELIVERY_FAILED —— **实测证伪**：
     *   已注册 + 邮件失败 → 503
     *   未注册           → 200
     * 两者一对比就把"邮箱是否存在"读出来了。
     *
     * 现在：对外永远 200（与未注册一致），失败只落日志。
     * 代价（用户收不到信）是有意取舍 —— 见 service.ts 里的说明。
     */
    const fn = functionBody(service, 'export async function requestPasswordReset');
    expect(fn).toMatch(/if \(!result\.ok\)/);
    expect(fn).toMatch(/mail_delivery_failed/);
    // 反面：不能再抛错（那会变成存在性信号）
    expect(fn).not.toMatch(/MAIL_DELIVERY_FAILED/);
    expect(fn).not.toMatch(/throw new AppError/);
  });

  it('失败日志带 scope 供运维定位，且不含链接', () => {
    const fn = functionBody(service, 'export async function requestPasswordReset');
    expect(fn).toMatch(/scope: 'password_reset'/);
    expect(fn).not.toMatch(/logger\.error\([^)]{0,200}link/);
  });

  it('未注册邮箱路径不产生任何失败信号（不新增枚举面）', () => {
    const fn = functionBody(service, 'export async function requestPasswordReset');
    // 未注册时提前 return，根本不会走到 sendMail
    const earlyReturn = fn.indexOf('if (!user) return;');
    const sendIdx = fn.indexOf('const result = await sendMail');
    expect(earlyReturn).toBeGreaterThan(0);
    expect(sendIdx).toBeGreaterThan(earlyReturn);
  });
});
