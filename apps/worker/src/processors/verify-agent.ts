/**
 * Agent 运行时端到端验证（不需要真实模型 API / Redis）。
 *
 * 验证什么：
 *   1. 多节点图（retrieve → llm → condition → llm）能否正确执行
 *   2. 变量在节点间正确传递（steps.<id>.* 可被后续节点引用）
 *   3. 条件分支按表达式结果选择
 *   4. 循环保护真的生效（配置写错时不会跑飞）
 *   5. 审批节点能挂起
 *   6. 节点级用量被累加到 run 总量
 *
 * 为什么需要它：
 *   单元测试覆盖了引擎的每个分支，但「真实图定义 + 真实表达式 + 真实节点执行器」
 *   的组合是另一回事——尤其变量作用域，跨节点引用最容易出现「拿不到上一节点的输出」。
 *
 * 用法：pnpm --filter @orbit/worker verify:agent
 */

import { evaluateExpression } from './expression.js';
import {
  executeGraph,
  type GraphDefinition,
  type NodeExecution,
  validateGraph,
} from './graph-engine.js';

type Check = { name: string; pass: boolean; detail: string };
const results: Check[] = [];
const record = (name: string, pass: boolean, detail = ''): void => {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

/** 模拟真实节点执行器：retrieve 返回伪上下文，llm 返回伪文本 */
function makeExecutor(options: { failAt?: string; lowConfidence?: boolean } = {}): {
  execute: (
    node: { id: string; type: string; config?: Record<string, unknown> },
    variables: { input: unknown; steps: Record<string, unknown>; vars: Record<string, unknown> },
  ) => Promise<NodeExecution>;
  calls: string[];
} {
  const calls: string[] = [];

  return {
    calls,
    execute: async (node, variables) => {
      calls.push(node.id);

      if (options.failAt === node.id) {
        return { ok: false, error: `模拟失败：${node.id}` };
      }

      switch (node.type) {
        case 'retrieve': {
          const query = (variables.input as { query?: string })?.query ?? '';
          return {
            ok: true,
            output: {
              query,
              contextBlock: '[1] 来源：《退款政策》第 3 页\n七天无理由退货。',
              chunkCount: 1,
              citations: [
                { chunkId: 'c1', documentId: 'd1', documentName: '退款政策.pdf', page: 3 },
              ],
            },
          };
        }

        case 'llm': {
          // 关键：读取上游 retrieve 的上下文（验证变量传递）
          const ctx = Object.values(variables.steps).find(
            (s) => s && typeof s === 'object' && 'contextBlock' in s,
          ) as { contextBlock?: string } | undefined;

          const text = ctx?.contextBlock
            ? '根据退款政策，七天无理由退货。'
            : '（无上下文）直接回答。';

          return {
            ok: true,
            output: {
              text,
              model: 'gpt-4o-mini',
              provider: 'openai',
              confidence: options.lowConfidence ? 0.3 : 0.92,
            },
            usage: {
              inputTokens: 120,
              outputTokens: 24,
              provider: 'openai',
              model: 'gpt-4o-mini',
              costUsd: 0.00036 + 0.00024,
            },
          };
        }

        case 'condition': {
          const expr = String(node.config?.expr ?? '');
          const { evaluateBoolean } = await import('./expression.js');
          const value = evaluateBoolean(expr, variables as unknown as Record<string, unknown>);
          return {
            ok: true,
            output: { expr, branch: value ? 'true' : 'false' },
            branch: value ? 'true' : 'false',
          };
        }

        case 'approval':
          return { ok: true, output: { awaiting: true }, awaitingApproval: true };

        case 'transform': {
          const assignments = (node.config?.set ?? {}) as Record<string, string>;
          const written: Record<string, unknown> = {};
          for (const [key, expression] of Object.entries(assignments)) {
            written[key] = evaluateExpression(
              expression,
              variables as unknown as Record<string, unknown>,
            );
          }
          Object.assign(variables.vars, written);
          return { ok: true, output: { vars: written } };
        }

        default:
          return { ok: false, error: `未实现：${node.type}` };
      }
    },
  };
}

async function main(): Promise<void> {
  // -------------------------------------------------------------------------
  console.log('\n— 图校验 —');
  // -------------------------------------------------------------------------
  const badGraph = {
    entry: 'a',
    nodes: [{ id: 'a', type: 'llm' as const }],
    edges: [{ from: 'a', to: 'ghost' }],
  };
  const badResult = validateGraph(badGraph);
  record(
    '边指向不存在的节点被发现',
    !badResult.valid && badResult.errors.some((e) => e.includes('ghost')),
    badResult.errors.join('; ').slice(0, 60),
  );

  // -------------------------------------------------------------------------
  console.log('\n— 多节点流程：retrieve → llm → condition → llm —');
  // -------------------------------------------------------------------------
  const ragGraph: GraphDefinition = {
    entry: 'retrieve',
    nodes: [
      { id: 'retrieve', type: 'retrieve', config: { knowledgeBaseId: 'kb1' } },
      { id: 'plan', type: 'llm', config: { route: 'fast' } },
      { id: 'check', type: 'condition', config: { expr: 'steps.plan.confidence > 0.7' } },
      { id: 'answer', type: 'llm', config: { route: 'smart' } },
      { id: 'fallback', type: 'llm', config: { route: 'fast' } },
    ],
    edges: [
      { from: 'retrieve', to: 'plan' },
      { from: 'plan', to: 'check' },
      { from: 'check', to: 'answer', when: 'true' },
      { from: 'check', to: 'fallback', when: 'false' },
    ],
  };

  const high = makeExecutor({ lowConfidence: false });
  const highResult = await executeGraph(ragGraph, { query: '退款要几天' }, high.execute);

  record('执行成功', highResult.status === 'succeeded', highResult.status);
  record(
    '走 true 分支（高置信度）',
    high.calls.includes('answer') && !high.calls.includes('fallback'),
    high.calls.join('→'),
  );
  record(
    'LLM 读到了上游 retrieve 的上下文（变量传递生效）',
    String((highResult.variables.steps.plan as { text?: string })?.text ?? '').includes(
      '七天无理由',
    ),
    String((highResult.variables.steps.plan as { text?: string })?.text ?? '').slice(0, 20),
  );
  record(
    '节点输出按 id 索引存储',
    'retrieve' in highResult.variables.steps && 'plan' in highResult.variables.steps,
    Object.keys(highResult.variables.steps).join(','),
  );

  const low = makeExecutor({ lowConfidence: true });
  await executeGraph(ragGraph, { query: '退款要几天' }, low.execute);
  record(
    '走 false 分支（低置信度）',
    low.calls.includes('fallback') && !low.calls.includes('answer'),
    low.calls.join('→'),
  );

  // -------------------------------------------------------------------------
  console.log('\n— 循环保护 —');
  // -------------------------------------------------------------------------
  const loopGraph: GraphDefinition = {
    entry: 'search',
    nodes: [
      { id: 'search', type: 'retrieve' },
      { id: 'check', type: 'condition', config: { expr: 'false' } },
    ],
    edges: [
      { from: 'search', to: 'check' },
      { from: 'check', to: 'search', when: 'false', maxIterations: 2 },
    ],
  };

  const loopExec = makeExecutor();
  const loopResult = await executeGraph(loopGraph, { query: 'x' }, loopExec.execute);

  record(
    '无限循环被上限拦住',
    loopResult.status === 'failed' && loopResult.errorCode === 'LOOP_LIMIT_EXCEEDED',
    loopResult.errorCode ?? loopResult.status,
  );
  record(
    '循环次数受控（未跑飞）',
    loopExec.calls.length <= 10,
    `${loopExec.calls.length} 次节点执行`,
  );

  // -------------------------------------------------------------------------
  console.log('\n— 失败传播 —');
  // -------------------------------------------------------------------------
  const failExec = makeExecutor({ failAt: 'plan' });
  const failResult = await executeGraph(ragGraph, { query: 'x' }, failExec.execute);

  record('中间节点失败 → run 失败', failResult.status === 'failed', failResult.status);
  record(
    '后续节点不再执行',
    !failExec.calls.includes('check') && !failExec.calls.includes('answer'),
    failExec.calls.join('→'),
  );
  record(
    '已执行的步骤被保留（可排障）',
    failResult.steps.length === 2,
    `${failResult.steps.length} 步`,
  );

  // -------------------------------------------------------------------------
  console.log('\n— 审批挂起 —');
  // -------------------------------------------------------------------------
  const approvalGraph: GraphDefinition = {
    entry: 'draft',
    nodes: [
      { id: 'draft', type: 'llm' },
      { id: 'review', type: 'approval' },
      { id: 'publish', type: 'llm' },
    ],
    edges: [
      { from: 'draft', to: 'review' },
      { from: 'review', to: 'publish' },
    ],
  };

  const approvalExec = makeExecutor();
  const approvalResult = await executeGraph(approvalGraph, { query: 'x' }, approvalExec.execute);

  record('遇到审批节点挂起', approvalResult.status === 'awaiting_approval', approvalResult.status);
  record('审批后节点未执行', !approvalExec.calls.includes('publish'), approvalExec.calls.join('→'));

  // -------------------------------------------------------------------------
  console.log('\n— transform 节点与 vars —');
  // -------------------------------------------------------------------------
  const transformGraph: GraphDefinition = {
    entry: 'plan',
    nodes: [
      { id: 'plan', type: 'llm' },
      {
        id: 'derive',
        type: 'transform',
        config: { set: { confident: 'steps.plan.confidence > 0.7' } },
      },
      { id: 'check', type: 'condition', config: { expr: 'vars.confident' } },
      { id: 'answer', type: 'llm' },
    ],
    edges: [
      { from: 'plan', to: 'derive' },
      { from: 'derive', to: 'check' },
      { from: 'check', to: 'answer', when: 'true' },
    ],
  };

  const transformExec = makeExecutor();
  const transformResult = await executeGraph(transformGraph, { query: 'x' }, transformExec.execute);

  record(
    'transform 写入 vars 并被后续表达式引用',
    transformResult.variables.vars.confident === true,
    String(transformResult.variables.vars.confident),
  );
  record('基于 vars 的分支生效', transformResult.status === 'succeeded', transformResult.status);

  // -------------------------------------------------------------------------
  console.log('\n— 用量汇总 —');
  // -------------------------------------------------------------------------
  const usageSteps = highResult.steps.filter((s) => s.execution.usage);
  const totalCost = usageSteps.reduce((sum, s) => sum + (s.execution.usage?.costUsd ?? 0), 0);
  record(
    '节点级 usage 可用于汇总',
    usageSteps.length >= 1 && totalCost > 0,
    `${usageSteps.length} 个节点有 usage，总成本 ${totalCost.toFixed(6)}`,
  );

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${'─'.repeat(60)}`);
  console.log(
    `总计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`,
  );
  if (failed.length > 0) {
    console.log('\n失败项：');
    for (const f of failed) console.log(`  ❌ ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  console.log('Agent 运行时端到端验证通过 ✅');
}

main().catch((error: unknown) => {
  console.error('\n验证脚本异常：', error);
  process.exit(1);
});
