import { findMatches, type Invariant, lineAt, type Violation } from './framework.js';

/**
 * 可靠性类不变量。
 *
 * 这几条的共同点：**兜底代码自己失效**，或**两个必须在一起的操作被拆开**。
 * 它们都不会让测试变红，只在生产出故障时才暴露。
 */

// ---------------------------------------------------------------------------
// 终态写入必须能扛数据库中断
// ---------------------------------------------------------------------------

/**
 * 不变量：把 run 标成终态的函数必须有重试（或至少不静默吞错）。
 *
 * ── 为什么 ──
 *
 *   这类函数被用作"执行出任何异常时的兜底"。但最需要兜底的场景
 *   （连接池耗尽、PG 重启、滚动重启）恰恰是它最容易失败的时候。
 *
 *   第十二轮的缺陷就是：`failRun` 只 `.catch()` 打日志 →
 *   数据库断 3 秒 → 状态没写进去 → run 永久停在 RUNNING，
 *   前端一直转圈，而没有任何机制会再碰它。
 *
 *   规则：`failRun` 里必须出现重试循环 + 最终抛出（让队列记录失败），
 *   不能只有 `.catch(logger...)`。
 */
export const runFinalizeMustRetry: Invariant = {
  name: 'run 终态写入必须有重试，不能只打日志',
  why:
    '兜底函数在自己最容易失败的时刻（数据库中断）静默失效，' +
    '会让 run 永久停在 RUNNING，前端一直转圈且无人会再处理它',
  files: ['apps/worker/src/processors/agent-run.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    const fnIdx = source.indexOf('async function failRun(');
    if (fnIdx < 0) {
      out.push({ file, line: 1, snippet: '(missing)', reason: '找不到 failRun 的实现' });
      return out;
    }
    // 函数体到下一个顶层 `}` 结束（用大括号配平）
    const body = extractFunctionBody(source, fnIdx);
    const line = source.slice(0, fnIdx).split('\n').length;

    if (!/for\s*\(\s*let\s+attempt/.test(body) && !/while\s*\(/.test(body)) {
      out.push({
        file,
        line,
        snippet: 'async function failRun(',
        reason: '没有重试循环（数据库瞬时中断就会失败）',
      });
    }
    if (!/throw\s+new\s+RunPersistError/.test(body)) {
      out.push({
        file,
        line,
        snippet: 'async function failRun(',
        reason: '最终失败时没有抛出（BullMQ 不会记录 job failed，只剩一行易忽略的日志）',
      });
    }
    // 反面：只有 .catch(logger) 的写法
    if (/^\s*\}\)?\.catch\(/m.test(body) && !body.includes('RunPersistError')) {
      out.push({
        file,
        line,
        snippet: 'async function failRun(',
        reason: '仍然只是 .catch() 打日志，异常被完全吞掉',
      });
    }
    return out;
  },
};

/** 从函数起始处取函数体（大括号配平，跳过字符串与注释已剥离） */
function extractFunctionBody(source: string, startIndex: number): string {
  const braceStart = source.indexOf('{', startIndex);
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
        if (depth === 0) return source.slice(braceStart, i + 1);
      }
    } else if (state === 'single' && ch === "'") state = 'code';
    else if (state === 'double' && ch === '"') state = 'code';
    else if (state === 'backtick' && ch === '`') state = 'code';
  }
  return source.slice(braceStart);
}

// ---------------------------------------------------------------------------
// 会话轮换必须原子
// ---------------------------------------------------------------------------

/**
 * 不变量：refresh token 的"撤销旧会话 + 创建新会话"必须在同一事务里。
 *
 * ── 为什么 ──
 *
 *   二者各自提交时，中间任何中断（进程崩溃、连接池耗尽、PG 重启）
 *   都会留下"旧会话已撤销、新会话不存在"：
 *   客户端拿到了 200 却没有对应会话，此后每次刷新都 401，只能重新登录。
 *
 *   第十二轮修过一次（把抢占改成条件 updateMany、失败不撤销整族），
 *   但仍是两个独立操作 —— 这次才真正包进 `$transaction`。
 */
export const refreshRotationMustBeAtomic: Invariant = {
  name: 'refresh 轮换的撤销与换发必须在同一事务',
  why:
    '两个操作分开提交时，中途崩溃会留下"旧会话已撤销、新会话不存在"，' +
    '用户此后每次刷新都 401，只能重新登录',
  files: ['apps/api/src/modules/auth/service.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    const txIdx = source.indexOf('prisma.$transaction(async (tx) =>');
    if (txIdx < 0) {
      out.push({
        file,
        line: 1,
        snippet: '(missing)',
        reason: '轮换没有包在 prisma.$transaction 里',
      });
      return out;
    }
    const txBody = extractFunctionBody(source, txIdx);
    const line = source.slice(0, txIdx).split('\n').length;

    if (!txBody.includes('tx.session.updateMany')) {
      out.push({
        file,
        line,
        snippet: 'prisma.$transaction(async (tx) =>',
        reason: '抢占旧会话没有用事务内的 tx（在事务外撤销 → 不在同一原子单元）',
      });
    }
    // 换发必须把 tx 传下去
    if (!/createSessionAndTokens\([\s\S]{0,200}?\btx\s*\)/.test(txBody)) {
      out.push({
        file,
        line,
        snippet: 'prisma.$transaction(async (tx) =>',
        reason: 'createSessionAndTokens 没有收到 tx（新会话在事务外创建）',
      });
    }
    // 反面：裸 prisma.session.updateMany 抢占
    if (/const claimed = await prisma\.session\.updateMany/.test(source)) {
      const idx = source.indexOf('const claimed = await prisma.session.updateMany');
      out.push({
        file,
        line: source.slice(0, idx).split('\n').length,
        snippet: 'const claimed = await prisma.session.updateMany',
        reason: '抢占用的是全局 prisma（不在事务内）',
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------------------
// 抢占失败不得撤销整族
// ---------------------------------------------------------------------------

/**
 * 不变量：抢占失败的分支里不能 `revokeFamily`。
 *
 * ── 为什么 ──
 *
 *   两条请求携带同一 refresh token 并发进来（前端重复提交、SSR+客户端各刷一次、
 *   弱网重试）时，抢占失败说明"另一个请求赢了这一轮"，属正常并发。
 *   此时撤销整族会把**赢家刚建好的新会话**一起干掉 ——
 *   用户刚刷新就被踢下线，而错误信息还说是"竞态"。
 *
 *   真正的重放由 `session.revokedAt` 非空那条分支处理，那里撤销整族是正确的。
 */
export const claimFailureMustNotRevokeFamily: Invariant = {
  name: '抢占失败分支不得撤销整族',
  why:
    '并发刷新时失败的那条会把赢家刚建好的新会话也撤销，' +
    '用户刚刷新就被踢下线，而错误信息显示为"竞态"',
  files: ['apps/api/src/modules/auth/service.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    for (const m of findMatches(source, /if\s*\(\s*claimed\.count\s*!==\s*1\s*\)/)) {
      // 该分支的语句：到 return / throw / 闭合括号
      const after = source.slice(m.index, m.index + 400);
      if (/revokeFamily/.test(after.split('}')[0] ?? '')) {
        out.push({
          file,
          line: m.line,
          snippet: lineAt(source, m.line),
          reason: '抢占失败分支里撤销了整族（会误杀并发请求刚建的新会话）',
        });
      }
    }
    return out;
  },
};

export const reliabilityInvariants: Invariant[] = [
  runFinalizeMustRetry,
  refreshRotationMustBeAtomic,
  claimFailureMustNotRevokeFamily,
];
