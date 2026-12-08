/**
 * 跨文件不变量检查。
 *
 * ── 为什么需要这个 ──
 *
 *   第十一/十二轮审查里反复出现两类问题：
 *
 *     1. **同一缺陷模式在多处**：`skipVectorOnMissingQueryVector` 在 chat 修了、
 *        worker 的检索节点漏了；`failRun` 加了兜底但它自己也会失败。
 *     2. **定义处与传递处脱节**：`embeddingUsage.priced` 字段定义了、
 *        记账处读了、但构造点没传 → 恒 false。
 *
 *   逐个缺陷写源码断言能防"改回去"，但**防不了"另一处还没改"** ——
 *   因为每条断言只盯着自己那一处。需要反过来：从"规则"出发扫描全部代码，
 *   任何违反规则的地方都报出来，且新增文件自动纳入。
 *
 * ── 与单元测试的分工 ──
 *
 *   行为测试验证"算得对不对"；这里验证"该做的防护有没有漏在某个角落"。
 *   两者互补：一个查结果，一个查覆盖面。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 一条不变量的检查结果 */
export interface Violation {
  /** 违反规则的相对路径 */
  file: string;
  /** 行号（1-based），便于直接跳转 */
  line: number;
  /** 该行的内容（截断），让人一眼看出问题 */
  snippet: string;
  /** 为什么这违反规则 */
  reason: string;
}

/** 一条不变量规则 */
export interface Invariant {
  /** 规则名（出现在失败信息里） */
  name: string;
  /** 一句话说明"不遵守会怎样" */
  why: string;
  /** 要扫描的文件（相对仓库根的 posix 路径） */
  files: string[];
  /** 解析 TypeScript 语法树的规则使用原文，由解析器识别注释和模板插值。 */
  sourceKind?: 'raw';
  /** 检查一个文件，返回该文件内的违规 */
  check: (file: string, source: string) => Violation[];
}

// ---------------------------------------------------------------------------
// 源码处理：把注释抹掉但保留行号
// ---------------------------------------------------------------------------

/**
 * 用空格替换注释内容，**保留换行与行号**。
 *
 * ⚠️ 为什么必须做这一步：本仓库的注释里大量出现反面示例代码
 *    （"早期是裸的 `prisma.platformAuditLog.create(...)`"、
 *     "`UPDATE invoices SET status = 'VOID'`"）。不剥注释的话，
 *    每一条规则都会自动报出一堆假违规，整个检查立刻失去可信度。
 *
 * ⚠️ 为什么不能用正则一把梭：`//` 出现在字符串里（如 `'https://...'`）时
 *    正则会把后面的代码误删。所以这里做**逐字符状态机**：
 *    只在 `code` 状态下识别注释起始，字符串/模板字面量里不认。
 */
type CommentState = 'code' | 'line' | 'block' | 'single' | 'double' | 'backtick';

interface StripStep {
  state: CommentState;
  /** 追加到输出的内容（注释被替换成空格，字符串内容原样保留） */
  emit: string;
  /** 是否跳过下一个字符（成对符号的第二个字符） */
  skipNext: boolean;
}

/** code 状态下是否构成注释起始；返回注释类型或 null */
function commentStart(kind: 'ts' | 'sql', ch: string, next: string): 'line' | 'block' | null {
  if (kind === 'ts' && ch === '/' && next === '/') return 'line';
  if (kind === 'sql' && ch === '-' && next === '-') return 'line';
  if (ch === '/' && next === '*') return 'block';
  return null;
}

/** code 状态下的字符串引号 → 对应状态 */
function quoteState(ch: string): CommentState | null {
  if (ch === "'") return 'single';
  if (ch === '"') return 'double';
  if (ch === '`') return 'backtick';
  return null;
}

/** 单个字符在给定状态下的转移。抽成纯函数后 stripComments 主循环只剩分发。 */
function stripStep(kind: 'ts' | 'sql', state: CommentState, ch: string, next: string): StripStep {
  const plain = (newState: CommentState, emit: string, skipNext = false): StripStep => ({
    state: newState,
    emit,
    skipNext,
  });

  switch (state) {
    case 'line':
      return plain('line', ' ');
    case 'block':
      return ch === '*' && next === '/' ? plain('code', '  ', true) : plain('block', ' ');
    case 'single':
      if (kind === 'ts' && ch === '\\' && next !== '') return plain(state, ch + next, true);
      // PostgreSQL 的 '' 是转义的单引号
      if (kind === 'sql' && ch === "'" && next === "'") return plain('single', "''", true);
      return plain(ch === "'" ? 'code' : 'single', ch);
    case 'double':
    case 'backtick': {
      const quote = state === 'double' ? '"' : '`';
      if (ch === '\\' && next !== '') return plain(state, ch + next, true);
      return plain(ch === quote ? 'code' : state, ch);
    }
    case 'code': {
      const comment = commentStart(kind, ch, next);
      if (comment) return plain(comment, '  ', true);
      const quoted = quoteState(ch);
      if (quoted) return plain(quoted, ch);
      return plain('code', ch);
    }
  }
}

export function stripComments(source: string, kind: 'ts' | 'sql'): string {
  const out: string[] = [];
  let state: CommentState = 'code';

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';

    if (ch === '\n') {
      // 换行：行注释结束，换行本身保留（行号不能乱）
      if (state === 'line') state = 'code';
      out.push(ch);
      continue;
    }

    const step = stripStep(kind, state, ch, next);
    state = step.state;
    out.push(step.emit);
    if (step.skipNext) i += 1;
  }

  return out.join('');
}

/** 行号索引：第 n 行（1-based）的原始内容 */
export function lineAt(source: string, line: number): string {
  return (source.split('\n')[line - 1] ?? '').trim().slice(0, 120);
}

// ---------------------------------------------------------------------------
// 匹配工具
// ---------------------------------------------------------------------------

/**
 * 找出某个"调用/模式"的**完整文本片段**（用于判断其内部是否包含某字段）。
 *
 * 为什么要括号配平而不是正则截取固定长度：
 *   `retriever.retrieve({ ... })` 的对象字面量可能几十行，
 *   固定窗口（上一个版本用过 500/3000 字符）会随无关改动而漏判或误判。
 */
/**
 * 从 `openIdx`（开括号位置）做配平扫描到匹配的闭括号，跳过字符串字面量。
 *
 * 供 extractCall / extractFunctionBody / extractBrace 共用：
 * 三者原来是同一份状态机的三份拷贝，改一处漏两处就会判错。
 * 配平失败（没遇到闭括号）时返回剩余全部，让调用方按"可疑"处理。
 */
export function scanBalanced(source: string, openIdx: number, open: string, close: string): string {
  let depth = 0;
  let state: 'code' | 'single' | 'double' | 'backtick' = 'code';

  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    if (state !== 'code') {
      if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        (state === 'backtick' && ch === '`')
      ) {
        state = 'code';
      }
      continue;
    }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return source.slice(openIdx, i + 1);
    }
  }

  return source.slice(openIdx);
}

export function extractCall(source: string, startIndex: number): string {
  const open = source.indexOf('(', startIndex);
  if (open < 0) return '';
  return scanBalanced(source, open, '(', ')');
}

/** 找到所有匹配位置（1-based 行号 + 索引） */
export function findMatches(
  source: string,
  pattern: RegExp,
): Array<{ index: number; line: number; match: string }> {
  const results: Array<{ index: number; line: number; match: string }> = [];
  const global = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  );
  let m: RegExpExecArray | null = global.exec(source);
  while (m !== null) {
    results.push({
      index: m.index,
      line: source.slice(0, m.index).split('\n').length,
      match: m[0],
    });
    // 防零宽匹配死循环
    if (m[0].length === 0) global.lastIndex += 1;
    m = global.exec(source);
  }
  return results;
}

// ---------------------------------------------------------------------------
// 运行器
// ---------------------------------------------------------------------------

export interface RepoReader {
  read: (relPath: string) => string;
}

export function createRepoReader(repoRoot: string): RepoReader {
  return {
    read(relPath: string): string {
      /**
       * ⚠️ **不要手动把 `/` 换成 `\\`（第十三轮 P1-1）。**
       *
       *   早期写的是 `relPath.replaceAll('/', '\\')` —— 那是 Windows 专用写法。
       *   在 Ubuntu CI 上，反斜杠不是分隔符，于是拼出：
       *
       *     /home/runner/work/orbit/apps\api\src\modules\chat\service.ts
       *
       *   这是一个**字面包含反斜杠的文件名**，`readFileSync` 直接 ENOENT，
       *   整个 `pnpm check:invariants` 崩掉 —— 把 CI 完全阻断。
       *
       *   Windows 上永远发现不了：`path.join` 会把 `/` 自动归一成 `\`，
       *   两种写法结果一样。这正是"本地全绿、CI 全红"的典型成因。
       *
       *   正确做法：交给 `path.join` 处理分隔符 —— 它按当前平台选择，
       *   传入的 posix 风格相对路径在 Windows 上也会被正确解析。
       */
      return readFileSync(join(repoRoot, relPath), 'utf8');
    },
  };
}

/**
 * 跑全部不变量，返回所有违规。
 *
 * 文件的注释会被剥离后再交给规则 —— 规则本身**不需要**关心注释，
 * 这消除了"每条规则都要自己滤注释"的重复与不一致。
 */
export function runInvariants(
  invariants: Invariant[],
  repo: RepoReader,
  kindOf: (file: string) => 'ts' | 'sql' = (file) => (file.endsWith('.sql') ? 'sql' : 'ts'),
): { violations: Array<Violation & { invariant: string; why: string }>; checkedFiles: number } {
  const violations: Array<Violation & { invariant: string; why: string }> = [];
  const originals = new Map<string, string>();
  const strippedSources = new Map<string, string>();

  for (const invariant of invariants) {
    for (const file of invariant.files) {
      let source = originals.get(file);
      if (source === undefined) {
        source = repo.read(file);
        originals.set(file, source);
      }
      if (invariant.sourceKind !== 'raw') {
        const stripped = strippedSources.get(file) ?? stripComments(source, kindOf(file));
        strippedSources.set(file, stripped);
        source = stripped;
      }
      for (const v of invariant.check(file, source)) {
        violations.push({ ...v, invariant: invariant.name, why: invariant.why });
      }
    }
  }

  return { violations, checkedFiles: originals.size };
}

/** 把违规列表格式化成可读报告（测试失败时直接看这个） */
export function formatViolations(
  violations: Array<Violation & { invariant: string; why: string }>,
): string {
  if (violations.length === 0) return '(无违规)';
  const byInvariant = new Map<string, typeof violations>();
  for (const v of violations) {
    const list = byInvariant.get(v.invariant) ?? [];
    list.push(v);
    byInvariant.set(v.invariant, list);
  }

  const lines: string[] = [];
  for (const [name, list] of byInvariant) {
    lines.push(`\n✗ ${name}`);
    lines.push(`  为什么重要：${list[0]?.why ?? ''}`);
    for (const v of list) {
      lines.push(`  · ${v.file}:${v.line}`);
      lines.push(`    ${v.snippet}`);
      lines.push(`    → ${v.reason}`);
    }
  }
  return lines.join('\n');
}
