import { extractCall, findMatches, type Invariant, lineAt, type Violation } from './framework.js';

/**
 * 检索与 embedding 相关的不变量。
 *
 * 归纳自第十一/十二轮审查里反复出现的同类缺陷。
 */

/** 生产代码里所有可能调用 retriever 的文件（测试与实现本身除外） */
const RETRIEVE_CALLERS = [
  'apps/api/src/modules/chat/service.ts',
  'apps/worker/src/processors/agent-run.ts',
];

/**
 * 不变量 1：调用 `retrieve()` 时必须显式声明"没有查询向量就跳过向量路"。
 *
 * ── 为什么 ──
 *
 *   `retrieve()` 的默认行为是：没传 `queryVector` 就在**事务内**调
 *   `embedQuery()` —— 那是一次外部 HTTP（最长 60s）。
 *
 *   而调用方不传向量的最常见原因恰恰是"在事务外算过了、失败了"。
 *   于是"降级"变成"在更糟的位置重试一次"：占着数据库连接等 60s、
 *   撞 15s 事务超时、并发几个检索就把连接池占满。
 *
 *   第十二轮就是这么漏的：chat 路径修了，worker 的检索节点没修 ——
 *   因为没有任何检查覆盖"所有调用点"。
 */
export const retrieveMustDeclareVectorSkip: Invariant = {
  name: 'retrieve() 必须显式传 skipVectorOnMissingQueryVector',
  why:
    '默认行为会在事务内调外部 HTTP 算向量，占连接 60s 并撞事务超时；' +
    '调用方不传向量通常正是因为"已经算失败了"，重试只会更糟',
  files: RETRIEVE_CALLERS,
  check(file, source): Violation[] {
    const out: Violation[] = [];
    for (const m of findMatches(source, /\.retrieve\s*\(/)) {
      const call = extractCall(source, m.index);
      /**
       * 第十三轮起 `RetrieveOptions` 是判别联合，三种状态必须选一种：
       *   queryVector / skipVectorOnMissingQueryVector / computeVectorInsideTransaction
       *
       * 类型层已经禁止"三个都不给"，所以这条规则现在主要防**生产代码
       * 用了 `computeVectorInsideTransaction`** —— 那是"在事务内发外部 HTTP"，
       * 类型上合法但生产不该用（只有单测和离线脚本可以）。
       */
      const usesInTx = call.includes('computeVectorInsideTransaction');
      if (usesInTx) {
        out.push({
          file,
          line: m.line,
          snippet: lineAt(source, m.line),
          reason: '生产代码用了 computeVectorInsideTransaction（会在事务内发起外部 HTTP）',
        });
        continue;
      }
      const declares =
        call.includes('skipVectorOnMissingQueryVector') || call.includes('queryVector');
      if (declares) continue;
      out.push({
        file,
        line: m.line,
        snippet: lineAt(source, m.line),
        reason: '调用 retrieve() 时没有声明向量来源（queryVector / skipVectorOnMissing）',
      });
    }
    return out;
  },
};

/**
 * 不变量 2：构造 embedding 用量时，`priced` 必须一起传递。
 *
 * ── 为什么 ──
 *
 *   `embeddingUsage` 会被落库成 `usage_events.metadata.priced`，语义是
 *   "这条成本是否按真实价目核算"。而 `costUsd === 0` 有两种截然不同的原因：
 *     1. 价格表里单价是 0（真的免费）
 *     2. 价格表里**没有这个模型**（配置缺失）
 *
 *   第十二轮踩的坑：把记账处的硬编码 `true` 改成了读 `priced`，
 *   但**构造 embeddingUsage 时没传这个字段** → 恒 undefined → 恒 false
 *   → 所有 embedding 都被标成"未定价"，即使价格表配了单价。
 *
 *   规则：只要在构造 `embeddingUsage = { ... }`，内部就必须出现 priced。
 */
export const embeddingUsageMustCarryPriced: Invariant = {
  name: 'embeddingUsage 必须带 priced 标记',
  why:
    'costUsd=0 既可能是"真免费"也可能是"价格表缺配置"；' +
    '不传递 priced 会让配置缺失被伪装成已核算，报表与账单都失真',
  files: ['apps/api/src/modules/chat/service.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    // 只认"赋值给 embeddingUsage"的对象字面量，不认类型声明 / 读取点
    for (const m of findMatches(source, /embeddingUsage\s*=\s*\{/)) {
      // 从 `{` 处配平取出对象字面量
      const braceStart = source.indexOf('{', m.index);
      if (braceStart < 0) continue;
      const literal = extractBrace(source, braceStart);
      if (literal.includes('priced')) continue;
      out.push({
        file,
        line: m.line,
        snippet: lineAt(source, m.line),
        reason: '构造 embeddingUsage 时没有带 priced 字段',
      });
    }
    return out;
  },
};

/** 取出 `{...}` 的完整文本（花括号配平，跳过字符串） */
function extractBrace(source: string, braceStart: number): string {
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

/**
 * 不变量 3：网关的 `embed()` 返回值必须包含 `priced`。
 *
 * 与不变量 2 是上下游关系：类型层已经强制 `priced: boolean`，
 * 但如果实现里忘了返回，类型断言（`as`）或未来重构可能让它悄悄消失。
 * 这条规则检查**实现**而不只是类型。
 */
export const gatewayEmbedReturnsPriced: Invariant = {
  name: 'gateway.embed() 必须返回 priced',
  why: '没有 priced 就无法区分"真免费"与"价格表缺配置"，下游记账只能猜',
  files: ['packages/llm/src/gateway.ts'],
  check(file, source): Violation[] {
    const out: Violation[] = [];
    const embedIdx = source.indexOf('async embed(');
    if (embedIdx < 0) {
      out.push({ file, line: 1, snippet: 'async embed(', reason: '找不到 embed 方法实现' });
      return out;
    }
    const body = source.slice(embedIdx, embedIdx + 12000);
    /**
     * 第十三轮：定价结论由 `embeddingPricingVerdict` 产生（branded 类型），
     * 不再允许"分别算 costUsd 和 priced" —— 那样容易只取成本丢掉标记。
     */
    if (!body.includes('embeddingPricingVerdict')) {
      out.push({
        file,
        line: source.slice(0, embedIdx).split('\n').length,
        snippet: 'async embed(',
        reason: 'embed() 没有用 embeddingPricingVerdict 产生定价结论',
      });
    }
    if (!/return \{[^}]*priced/.test(body)) {
      out.push({
        file,
        line: source.slice(0, embedIdx).split('\n').length,
        snippet: 'async embed(',
        reason: 'embed() 的返回对象里没有 priced',
      });
    }
    return out;
  },
};

export const retrievalInvariants: Invariant[] = [
  retrieveMustDeclareVectorSkip,
  embeddingUsageMustCarryPriced,
  gatewayEmbedReturnsPriced,
];
