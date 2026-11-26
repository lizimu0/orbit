import { describe, expect, it } from 'vitest';
import {
  executeGraph,
  type GraphDefinition,
  type NodeExecution,
  type NodeExecutor,
} from './graph-engine.js';

/**
 * 审批挂起与恢复测试。
 *
 * 为什么这块单独测：
 *   审批可能等待几小时。恢复时必须**接着跑**而不是从头重跑——
 *   从头重跑会产生重复的模型调用（重复计费），且结果不可复现。
 *
 * 三个必须成立的约束：
 *   1. 挂起时记录「从哪恢复」（审批节点的出边目标，不是审批节点本身）
 *   2. 恢复时变量作用域完整（否则后续条件判断全错）
 *   3. 恢复时不重复执行已完成节点
 */

const approvalGraph: GraphDefinition = {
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

function makeExecutor(script: Record<string, NodeExecution> = {}): {
  executor: NodeExecutor;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    executor: async (node, variables) => {
      calls.push(node.id);
      const preset = script[node.id];
      if (preset) return preset;

      // 默认行为：llm 返回带 text 的输出，condition 用表达式求值
      if (node.type === 'condition') {
        const expr = String(node.config?.expr ?? 'false');
        const value = expr.includes('!=') ? true : false;
        return {
          ok: true,
          output: { branch: value ? 'true' : 'false' },
          branch: value ? 'true' : 'false',
        };
      }
      if (node.type === 'approval') {
        return { ok: true, output: { awaiting: true }, awaitingApproval: true };
      }
      return {
        ok: true,
        output: { text: `output of ${node.id}`, at: variables.steps },
      };
    },
  };
}

describe('挂起：记录恢复位置', () => {
  it('返回 awaitingNodeId 与 nextNodeId', async () => {
    const { executor } = makeExecutor();
    const result = await executeGraph(approvalGraph, { query: 'x' }, executor);

    expect(result.status).toBe('awaiting_approval');
    expect(result.awaitingNodeId).toBe('review');
    // 关键：nextNodeId 是审批节点的出边目标，不是审批节点本身
    expect(result.nextNodeId).toBe('publish');
  });

  it('挂起时不执行下游节点', async () => {
    const { executor, calls } = makeExecutor();
    await executeGraph(approvalGraph, { query: 'x' }, executor);

    expect(calls).toEqual(['draft', 'review']);
    expect(calls).not.toContain('publish');
  });

  it('挂起前的变量状态可用于快照', async () => {
    const { executor } = makeExecutor();
    const result = await executeGraph(approvalGraph, { query: 'x' }, executor);

    // draft 的输出被保留（at 字段引用了当时的 steps 快照，不做精确匹配）
    expect(result.variables.steps.draft).toMatchObject({ text: 'output of draft' });
    expect(result.variables.input).toEqual({ query: 'x' });
  });

  it('审批节点为终点时 nextNodeId 为空（恢复后直接结束）', async () => {
    const terminalApproval: GraphDefinition = {
      entry: 'review',
      nodes: [{ id: 'review', type: 'approval' }],
      edges: [],
    };

    const { executor } = makeExecutor();
    const result = await executeGraph(terminalApproval, {}, executor);

    expect(result.status).toBe('awaiting_approval');
    expect(result.awaitingNodeId).toBe('review');
    expect(result.nextNodeId).toBeUndefined();
  });
});

describe('恢复：从快照继续', () => {
  it('从 nextNodeId 继续执行，不重复 draft / review', async () => {
    const { executor } = makeExecutor();

    // 1) 先跑到挂起
    const suspended = await executeGraph(approvalGraph, { query: 'x' }, executor);
    expect(suspended.status).toBe('awaiting_approval');

    // 2) 恢复
    const { executor: resumeExecutor, calls: resumeCalls } = makeExecutor();
    const resumed = await executeGraph(approvalGraph, suspended.variables.input, resumeExecutor, {
      resume: {
        fromNodeId: suspended.nextNodeId ?? 'publish',
        steps: suspended.variables.steps,
        vars: suspended.variables.vars,
        input: suspended.variables.input,
      },
    });

    // 关键：恢复后不应再执行 draft 与 review
    expect(resumeCalls).not.toContain('draft');
    expect(resumeCalls).not.toContain('review');
    expect(resumeCalls[0]).toBe('publish');
    expect(resumed.status).toBe('succeeded');
  });

  it('恢复时变量作用域完整（后续条件判断正确）', async () => {
    const { executor } = makeExecutor();
    const suspended = await executeGraph(approvalGraph, { query: 'x' }, executor);

    const { executor: resumeExecutor } = makeExecutor();
    const resumed = await executeGraph(approvalGraph, suspended.variables.input, resumeExecutor, {
      resume: {
        fromNodeId: suspended.nextNodeId ?? 'publish',
        steps: suspended.variables.steps,
        vars: suspended.variables.vars,
        input: suspended.variables.input,
      },
    });

    // 恢复后执行的节点仍能看到之前的 draft 输出
    expect(resumed.variables.steps.draft).toBeDefined();
    // 也能看到恢复后新执行的 publish 输出
    expect(resumed.variables.steps.publish).toBeDefined();
  });

  it('恢复后取消完成（走到图末尾）', async () => {
    const { executor } = makeExecutor();
    const suspended = await executeGraph(approvalGraph, { query: 'x' }, executor);

    const { executor: resumeExecutor, calls } = makeExecutor();
    const resumed = await executeGraph(approvalGraph, suspended.variables.input, resumeExecutor, {
      resume: {
        fromNodeId: suspended.nextNodeId ?? 'publish',
        steps: suspended.variables.steps,
        vars: suspended.variables.vars,
        input: suspended.variables.input,
      },
    });

    // publish → check → notify（走 true 分支）
    expect(calls).toEqual(['publish', 'check', 'notify']);
    expect(resumed.status).toBe('succeeded');
  });

  it('恢复起点不存在时给出明确错误（图定义已变更）', async () => {
    const { executor } = makeExecutor();
    const suspended = await executeGraph(approvalGraph, { query: 'x' }, executor);

    const result = await executeGraph(approvalGraph, {}, executor, {
      resume: {
        fromNodeId: 'node-that-was-deleted',
        steps: suspended.variables.steps,
        vars: suspended.variables.vars,
        input: suspended.variables.input,
      },
    });

    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('RESUME_NODE_MISSING');
    expect(result.errorMessage).toContain('node-that-was-deleted');
  });

  it('恢复后的循环保护仍然生效（不会被绕过）', async () => {
    const loopAfterApproval: GraphDefinition = {
      entry: 'review',
      nodes: [
        { id: 'review', type: 'approval' },
        { id: 'search', type: 'condition', config: { expr: 'false' } },
      ],
      edges: [
        { from: 'review', to: 'search' },
        { from: 'search', to: 'search', when: 'false', maxIterations: 2 },
      ],
    };

    // 直接以恢复模式从 search 开始，模拟无限自循环
    const { executor } = makeExecutor({
      search: { ok: true, output: { branch: 'false' }, branch: 'false' },
    });

    const result = await executeGraph(loopAfterApproval, {}, executor, {
      resume: { fromNodeId: 'search', steps: {}, vars: {}, input: {} },
    });

    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('LOOP_LIMIT_EXCEEDED');
  });
});

describe('快照完整性', () => {
  it('快照包含 input / steps / vars 三部分', async () => {
    const { executor } = makeExecutor();
    const suspended = await executeGraph(approvalGraph, { query: '退款' }, executor);

    // 这三项是恢复所必需的：缺任何一项都会让恢复后的表达式作用域不完整
    expect(suspended.variables.input).toEqual({ query: '退款' });
    expect(typeof suspended.variables.steps).toBe('object');
    expect(typeof suspended.variables.vars).toBe('object');
  });

  it('恢复时 vars 被保留（transform 写入的自定义变量不丢）', async () => {
    const withVarGraph: GraphDefinition = {
      entry: 'setVar',
      nodes: [
        { id: 'setVar', type: 'transform', config: { set: { flag: '1 > 0' } } },
        { id: 'review', type: 'approval' },
        { id: 'useVar', type: 'llm' },
      ],
      edges: [
        { from: 'setVar', to: 'review' },
        { from: 'review', to: 'useVar' },
      ],
    };

    const calls: string[] = [];
    const executor: NodeExecutor = async (node, variables) => {
      calls.push(node.id);
      if (node.type === 'transform') {
        variables.vars.flag = true;
        return { ok: true, output: { vars: { flag: true } } };
      }
      if (node.type === 'approval') {
        return { ok: true, awaitingApproval: true, output: {} };
      }
      return { ok: true, output: { sawFlag: variables.vars.flag } };
    };

    const suspended = await executeGraph(withVarGraph, {}, executor);
    expect(suspended.variables.vars.flag).toBe(true);

    // 恢复执行器必须读取变量：这里显式构造而不是用默认 makeExecutor，
    // 否则测的就不是「vars 是否被还原」而是「默认执行器会不会读 vars」。
    const resumeExecutor: NodeExecutor = async (_node, variables) => ({
      ok: true,
      output: { sawFlag: variables.vars.flag },
    });

    const resumed = await executeGraph(withVarGraph, {}, resumeExecutor, {
      resume: {
        fromNodeId: 'useVar',
        steps: suspended.variables.steps,
        vars: suspended.variables.vars,
        input: suspended.variables.input,
      },
    });

    // 恢复后 useVar 能看到之前 transform 写入的 vars
    expect((resumed.variables.steps.useVar as { sawFlag?: boolean })?.sawFlag).toBe(true);
  });
});
