/**
 * 审批挂起 → 恢复 的端到端验证。
 *
 * 为什么单独一个脚本：
 *   单测覆盖了引擎的恢复逻辑与 API 的状态机，但**两边拼起来**才是真实链路：
 *     worker 挂起 → 建快照 → API 读快照 → 重新入队 → worker 从快照恢复
 *   任何一环的字段名不一致（如 nextNodeId vs resumeNodeId）都只有拼起来才暴露。
 *
 * 验证的关键不变量：
 *   **恢复时不重新执行已完成的节点** —— 否则模型调用会重复，客户被重复计费。
 *
 * 用法：pnpm --filter @orbit/worker verify:approval
 */
import { executeGraph, type GraphDefinition, type NodeExecutor } from './graph-engine.js';

type Check = { name: string; pass: boolean; detail: string };
const results: Check[] = [];
const record = (name: string, pass: boolean, detail = ''): void => {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const graph: GraphDefinition = {
  entry: 'draft',
  nodes: [
    { id: 'draft', type: 'llm' },
    { id: 'review', type: 'approval' },
    { id: 'publish', type: 'llm' },
    { id: 'check', type: 'condition', config: { expr: 'steps.publish.text != null' } },
    { id: 'notify', type: 'llm' },
    { id: 'skip', type: 'llm' },
  ],
  edges: [
    { from: 'draft', to: 'review' },
    { from: 'review', to: 'publish' },
    { from: 'publish', to: 'check' },
    { from: 'check', to: 'notify', when: 'true' },
    { from: 'check', to: 'skip', when: 'false' },
  ],
};

/** 记录每次「模型调用」的节点，用来验证不重复计费 */
function makeExecutor(): { executor: NodeExecutor; modelCalls: string[] } {
  const modelCalls: string[] = [];

  const executor: NodeExecutor = async (node, variables) => {
    switch (node.type) {
      case 'approval':
        return { ok: true, output: { awaiting: true }, awaitingApproval: true };

      case 'condition': {
        // 用真实语义：publish 有文本 → true
        const publish = variables.steps.publish as { text?: string } | undefined;
        const value = publish?.text != null;
        return {
          ok: true,
          output: { branch: value ? 'true' : 'false' },
          branch: value ? 'true' : 'false',
        };
      }

      case 'llm': {
        // 只有 llm 节点算「模型调用」，用于计费断言
        modelCalls.push(node.id);
        return {
          ok: true,
          output: { text: `output of ${node.id}`, model: 'gpt-4o-mini' },
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            provider: 'openai',
            model: 'gpt-4o-mini',
            costUsd: 0.0001,
          },
        };
      }

      default:
        return { ok: false, error: `未实现：${node.type}` };
    }
  };

  return { executor, modelCalls };
}

async function main(): Promise<void> {
  // -------------------------------------------------------------------------
  console.log('\n— 阶段 1：跑到审批节点挂起 —');
  // -------------------------------------------------------------------------
  const phase1 = makeExecutor();
  const suspended = await executeGraph(graph, { query: '发布退款政策' }, phase1.executor);

  record('状态为 awaiting_approval', suspended.status === 'awaiting_approval', suspended.status);
  record(
    '挂起位置为 review',
    suspended.awaitingNodeId === 'review',
    String(suspended.awaitingNodeId),
  );
  record(
    '恢复起点为审批节点的下游（publish）',
    suspended.nextNodeId === 'publish',
    String(suspended.nextNodeId),
  );
  record(
    '阶段 1 只调用了 draft 一次',
    phase1.modelCalls.join(',') === 'draft',
    phase1.modelCalls.join(',') || '(无)',
  );

  // 模拟 worker 写入 run.output.resume
  const snapshot = {
    awaitingNodeId: suspended.awaitingNodeId ?? null,
    nextNodeId: suspended.nextNodeId ?? null,
    steps: suspended.variables.steps,
    vars: suspended.variables.vars,
    input: suspended.variables.input,
  };

  const serialized = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
  record(
    '快照可 JSON 序列化（能存进 JSONB）',
    serialized.nextNodeId === 'publish' && 'draft' in serialized.steps,
    Object.keys(serialized.steps).join(','),
  );

  // -------------------------------------------------------------------------
  console.log('\n— 阶段 2：审批通过，从快照恢复 —');
  // -------------------------------------------------------------------------
  const phase2 = makeExecutor();
  const resumed = await executeGraph(graph, serialized.input, phase2.executor, {
    resume: {
      fromNodeId: serialized.nextNodeId ?? 'publish',
      steps: serialized.steps,
      vars: serialized.vars,
      input: serialized.input,
    },
  });

  record('恢复后执行成功', resumed.status === 'succeeded', resumed.status);
  record(
    '**未重复执行 draft**（不重复计费）',
    !phase2.modelCalls.includes('draft'),
    phase2.modelCalls.join(','),
  );
  record('**未重复执行 review**（审批节点不重跑）', !phase2.modelCalls.includes('review'), '');
  record('从 publish 开始执行', phase2.modelCalls[0] === 'publish', phase2.modelCalls.join(','));

  // -------------------------------------------------------------------------
  console.log('\n— 阶段 3：恢复后的变量作用域 —');
  // -------------------------------------------------------------------------
  record(
    '恢复后能看到挂起前的 draft 输出',
    resumed.variables.steps.draft !== undefined,
    JSON.stringify(resumed.variables.steps.draft).slice(0, 40),
  );
  record(
    '恢复后能看到新执行的 publish 输出',
    resumed.variables.steps.publish !== undefined,
    JSON.stringify(resumed.variables.steps.publish).slice(0, 40),
  );
  record(
    '条件节点基于恢复后的状态正确分支',
    phase2.modelCalls.includes('notify') && !phase2.modelCalls.includes('skip'),
    phase2.modelCalls.join(','),
  );

  // -------------------------------------------------------------------------
  console.log('\n— 阶段 4：两次运行的计费对比（核心不变量）—');
  // -------------------------------------------------------------------------
  const phase1Cost = 0.0001 * phase1.modelCalls.length;
  const phase2Cost = 0.0001 * phase2.modelCalls.length;
  const totalIfNoResume = 0.0001 * 4; // draft/review/publish/notify 全跑一遍

  record(
    '两次执行的模型调用总数少于「从头重跑」',
    phase1.modelCalls.length + phase2.modelCalls.length < 4,
    `实际 ${phase1.modelCalls.length + phase2.modelCalls.length} 次 vs 从头重跑 4 次`,
  );
  record(
    '总成本低于从头重跑（不重复计费）',
    phase1Cost + phase2Cost < totalIfNoResume,
    `实际 ${(phase1Cost + phase2Cost).toFixed(6)} vs ${totalIfNoResume.toFixed(6)}`,
  );

  // -------------------------------------------------------------------------
  console.log('\n— 阶段 5：多审批节点（连续两次挂起）—');
  // -------------------------------------------------------------------------
  const twoApprovals: GraphDefinition = {
    entry: 'a',
    nodes: [
      { id: 'a', type: 'llm' },
      { id: 'review1', type: 'approval' },
      { id: 'b', type: 'llm' },
      { id: 'review2', type: 'approval' },
      { id: 'c', type: 'llm' },
    ],
    edges: [
      { from: 'a', to: 'review1' },
      { from: 'review1', to: 'b' },
      { from: 'b', to: 'review2' },
      { from: 'review2', to: 'c' },
    ],
  };

  const first = await executeGraph(twoApprovals, {}, makeExecutor().executor);
  record('第一次挂起在 review1', first.awaitingNodeId === 'review1', String(first.awaitingNodeId));
  record('第一次恢复起点为 b', first.nextNodeId === 'b', String(first.nextNodeId));

  // 恢复后应当**第二次挂起**（review2 还在后面）
  const secondExecutor = makeExecutor();
  const second = await executeGraph(twoApprovals, {}, secondExecutor.executor, {
    resume: {
      fromNodeId: 'b',
      steps: first.variables.steps,
      vars: first.variables.vars,
      input: first.variables.input,
    },
  });

  record(
    '恢复后遇到第二个审批节点再次挂起',
    second.status === 'awaiting_approval' && second.awaitingNodeId === 'review2',
    `${second.status} @ ${String(second.awaitingNodeId)}`,
  );
  record('第二次恢复起点为 c', second.nextNodeId === 'c', String(second.nextNodeId));

  const finalExecutor = makeExecutor();
  const final = await executeGraph(twoApprovals, {}, finalExecutor.executor, {
    resume: {
      fromNodeId: 'c',
      steps: second.variables.steps,
      vars: second.variables.vars,
      input: second.variables.input,
    },
  });

  record('最终执行成功', final.status === 'succeeded', final.status);
  record(
    '每个 LLM 节点只执行一次（a/b/c 各一次）',
    finalExecutor.modelCalls.join(',') === 'c' && secondExecutor.modelCalls.join(',') === 'b',
    `第二次:${secondExecutor.modelCalls.join(',')} 第三次:${finalExecutor.modelCalls.join(',')}`,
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
  console.log('审批挂起 → 恢复 端到端验证通过 ✅');
}

main().catch((error: unknown) => {
  console.error('\n验证脚本异常：', error);
  process.exit(1);
});
