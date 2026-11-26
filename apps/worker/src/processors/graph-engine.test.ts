import { describe, expect, it } from 'vitest';
import {
  createVariables,
  evalCondition,
  executeGraph,
  type GraphDefinition,
  type NodeExecution,
  type NodeExecutor,
  pickEdge,
  validateGraph,
} from './graph-engine.js';

/**
 * 图执行引擎测试。
 *
 * 重点在**边界与失败语义**，因为这类 bug 在生产里最难复现：
 *   - 死循环保护（配置写错导致无限跳转）
 *   - 不可达节点（配置残留，白占预算）
 *   - 缺边时是「正常结束」还是「异常」
 *   - 条件表达式写错是「走 false」还是「节点失败」
 */

// ---------------------------------------------------------------------------
// 图定义校验
// ---------------------------------------------------------------------------

describe('validateGraph', () => {
  const validGraph: GraphDefinition = {
    entry: 'start',
    nodes: [
      { id: 'start', type: 'retrieve' },
      { id: 'answer', type: 'llm' },
    ],
    edges: [{ from: 'start', to: 'answer' }],
  };

  it('合法图通过校验', () => {
    const result = validateGraph(validGraph);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.nodes.size).toBe(2);
  });

  it('缺少 entry 报错', () => {
    const result = validateGraph({ ...validGraph, entry: '' });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('entry'))).toBe(true);
  });

  it('entry 指向不存在的节点报错', () => {
    const result = validateGraph({ ...validGraph, entry: 'ghost' });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('入口节点'))).toBe(true);
  });

  it('边指向不存在的节点报错（最常见的配置错误）', () => {
    const broken = {
      ...validGraph,
      edges: [{ from: 'start', to: 'nonexistent' }],
    };
    const result = validateGraph(broken);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('终点节点不存在'))).toBe(true);
  });

  it('节点 id 重复报错', () => {
    const dup = {
      ...validGraph,
      nodes: [
        { id: 'start', type: 'retrieve' as const },
        { id: 'start', type: 'llm' as const },
      ],
      edges: [],
    };
    const result = validateGraph(dup);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('重复'))).toBe(true);
  });

  it('不支持的节点类型报错', () => {
    const bad = {
      entry: 'x',
      nodes: [{ id: 'x', type: 'not-a-type' as never }],
      edges: [],
    };
    const result = validateGraph(bad);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('不受支持'))).toBe(true);
  });

  it('不可达节点报错（配置残留）', () => {
    const orphan = {
      ...validGraph,
      nodes: [...validGraph.nodes, { id: 'orphan', type: 'llm' as const }],
    };
    const result = validateGraph(orphan);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('不可达'))).toBe(true);
  });

  it('空 nodes 报错', () => {
    expect(validateGraph({ entry: 'a', nodes: [], edges: [] }).valid).toBe(false);
    expect(validateGraph(null).valid).toBe(false);
    expect(validateGraph('not a graph').valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

/** 构造一个按节点 id 返回预设结果的执行器 */
function scriptedExecutor(script: Record<string, NodeExecution | (() => Promise<NodeExecution>)>): {
  executor: NodeExecutor;
  calls: string[];
} {
  const calls: string[] = [];
  const executor: NodeExecutor = async (node, variables) => {
    calls.push(node.id);
    const entry = script[node.id];
    if (!entry) return { ok: true, output: { nodeId: node.id } };
    if (typeof entry === 'function') return entry();
    // 允许用函数生成动态结果（引用 variables）
    void variables;
    return entry;
  };
  return { executor, calls };
}

describe('executeGraph：线性流程', () => {
  const linear: GraphDefinition = {
    entry: 'a',
    nodes: [
      { id: 'a', type: 'retrieve' },
      { id: 'b', type: 'llm' },
      { id: 'c', type: 'transform' },
    ],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ],
  };

  it('按顺序执行所有节点', async () => {
    const { executor, calls } = scriptedExecutor({});
    const result = await executeGraph(linear, { q: 'x' }, executor);

    expect(result.status).toBe('succeeded');
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(result.steps).toHaveLength(3);
  });

  it('节点输出被写入 variables.steps', async () => {
    const { executor } = scriptedExecutor({
      a: { ok: true, output: { text: 'retrieved' } },
      b: { ok: true, output: { answer: 'done' } },
    });

    const result = await executeGraph(linear, {}, executor);

    expect(result.variables.steps.a).toEqual({ text: 'retrieved' });
    expect(result.variables.steps.b).toEqual({ answer: 'done' });
  });

  it('执行器抛异常被转成节点失败（不冒泡）', async () => {
    const { executor } = scriptedExecutor({
      b: async () => {
        throw new Error('上游炸了');
      },
    });

    const result = await executeGraph(linear, {}, executor);

    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('STEP_FAILED');
    expect(result.errorMessage).toContain('上游炸了');
  });

  it('中间节点失败时后续节点不再执行（保留已执行的步骤）', async () => {
    const { executor, calls } = scriptedExecutor({
      b: { ok: false, error: '模型拒绝' },
    });

    const result = await executeGraph(linear, {}, executor);

    expect(result.status).toBe('failed');
    // c 不应被执行
    expect(calls).toEqual(['a', 'b']);
    expect(result.steps).toHaveLength(2);
    expect(result.errorMessage).toContain('模型拒绝');
  });
});

describe('executeGraph：条件分支', () => {
  const branching: GraphDefinition = {
    entry: 'check',
    nodes: [
      { id: 'check', type: 'condition' },
      { id: 'yes', type: 'llm' },
      { id: 'no', type: 'tool' },
    ],
    edges: [
      { from: 'check', to: 'yes', when: 'true' },
      { from: 'check', to: 'no', when: 'false' },
    ],
  };

  it('branch=true 走 yes 分支', async () => {
    const { executor, calls } = scriptedExecutor({
      check: { ok: true, branch: 'true', output: { result: 'true' } },
      yes: { ok: true, output: { done: true } },
    });

    const result = await executeGraph(branching, {}, executor);

    expect(result.status).toBe('succeeded');
    expect(calls).toEqual(['check', 'yes']);
  });

  it('branch=false 走 no 分支', async () => {
    const { executor, calls } = scriptedExecutor({
      check: { ok: true, branch: 'false' },
      no: { ok: true, output: {} },
    });

    const result = await executeGraph(branching, {}, executor);

    expect(calls).toEqual(['check', 'no']);
    expect(result.status).toBe('succeeded');
  });

  it('条件节点无匹配边时图结束（而不是挂住）', async () => {
    const onlyTrue = {
      entry: 'check',
      nodes: [
        { id: 'check', type: 'condition' as const },
        { id: 'yes', type: 'llm' as const },
      ],
      edges: [{ from: 'check', to: 'yes', when: 'true' as const }],
    };

    const { executor } = scriptedExecutor({
      check: { ok: true, branch: 'false' },
    });

    const result = await executeGraph(onlyTrue, {}, executor);
    expect(result.status).toBe('succeeded');
  });
});

describe('executeGraph：审批挂起', () => {
  const withApproval: GraphDefinition = {
    entry: 'a',
    nodes: [
      { id: 'a', type: 'llm' },
      { id: 'review', type: 'approval' },
      { id: 'b', type: 'llm' },
    ],
    edges: [
      { from: 'a', to: 'review' },
      { from: 'review', to: 'b' },
    ],
  };

  it('遇到 approval 节点立即挂起，不继续执行', async () => {
    const { executor, calls } = scriptedExecutor({
      review: { ok: true, awaitingApproval: true, output: { awaiting: true } },
    });

    const result = await executeGraph(withApproval, {}, executor);

    expect(result.status).toBe('awaiting_approval');
    expect(calls).toEqual(['a', 'review']);
    // 后续节点未执行
    expect(calls).not.toContain('b');
  });
});

describe('executeGraph：循环保护', () => {
  const loopGraph: GraphDefinition = {
    entry: 'search',
    nodes: [
      { id: 'search', type: 'tool' },
      { id: 'check', type: 'condition' },
      { id: 'answer', type: 'llm' },
    ],
    edges: [
      { from: 'search', to: 'check' },
      { from: 'check', to: 'search', when: 'false', maxIterations: 2 },
      { from: 'check', to: 'answer', when: 'true' },
    ],
  };

  it('循环次数在上限内正常结束', async () => {
    let checkCount = 0;
    const { executor } = scriptedExecutor({
      check: async () => {
        checkCount += 1;
        // 第 3 次检查时返回 true，跳出循环
        return { ok: true, branch: checkCount >= 3 ? 'true' : 'false' };
      },
    });

    const result = await executeGraph(loopGraph, {}, executor);

    expect(result.status).toBe('succeeded');
    expect(checkCount).toBe(3);
  });

  it('超过 maxIterations 时报 LOOP_LIMIT_EXCEEDED', async () => {
    const { executor } = scriptedExecutor({
      // 永远返回 false → 无限回到 search
      check: { ok: true, branch: 'false' },
    });

    const result = await executeGraph(loopGraph, {}, executor);

    // check→search 边 maxIterations=2，第 3 次回跳时失败
    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('LOOP_LIMIT_EXCEEDED');
    expect(result.errorMessage).toContain('search');
  });

  it('全局 maxSteps 是最后一道防线（边未声明上限时）', async () => {
    const noLimit: GraphDefinition = {
      entry: 'a',
      nodes: [
        { id: 'a', type: 'condition' },
        { id: 'b', type: 'llm' },
      ],
      edges: [
        { from: 'a', to: 'b', when: 'false' },
        { from: 'b', to: 'a' },
      ],
    };

    const { executor } = scriptedExecutor({
      a: { ok: true, branch: 'false' },
    });

    const result = await executeGraph(noLimit, {}, executor, { maxSteps: 7 });

    expect(result.status).toBe('failed');
    // 要么触发循环上限（默认 3），要么触发 maxSteps —— 两者都是失败，且不会无限跑
    expect(['LOOP_LIMIT_EXCEEDED', 'MAX_STEPS_EXCEEDED']).toContain(result.errorCode);
  });

  it('默认循环上限为 3（未声明 maxIterations 时）', async () => {
    const noDeclared: GraphDefinition = {
      entry: 'a',
      nodes: [
        { id: 'a', type: 'condition' },
        { id: 'b', type: 'llm' },
      ],
      edges: [
        { from: 'a', to: 'b', when: 'false' },
        { from: 'b', to: 'a' },
      ],
    };

    const { executor } = scriptedExecutor({ a: { ok: true, branch: 'false' } });
    const result = await executeGraph(noDeclared, {}, executor, { maxSteps: 100 });

    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('LOOP_LIMIT_EXCEEDED');
  });
});

describe('pickEdge', () => {
  const edges = [
    { from: 'a', to: 'yes', when: 'true' as const },
    { from: 'a', to: 'no', when: 'false' as const },
    { from: 'a', to: 'always' },
  ];

  it('branch=true 优先匹配带 when 的边', () => {
    expect(pickEdge(edges, 'a', 'true')?.to).toBe('yes');
  });

  it('branch=false 匹配另一条', () => {
    expect(pickEdge(edges, 'a', 'false')?.to).toBe('no');
  });

  it('无 branch 时取无条件边', () => {
    expect(pickEdge(edges, 'a', undefined)?.to).toBe('always');
  });

  it('无匹配边时返回 undefined', () => {
    expect(pickEdge([{ from: 'a', to: 'x', when: 'true' }], 'a', 'false')).toBeUndefined();
  });

  it('没有出边时返回 undefined（图结束）', () => {
    expect(pickEdge(edges, 'other', 'true')).toBeUndefined();
  });
});

describe('evalCondition', () => {
  const variables = createVariables({ query: 'x' });
  variables.steps.plan = { confidence: 0.82 };

  it('表达式为真返回 branch=true', () => {
    const result = evalCondition('steps.plan.confidence > 0.7', variables);
    expect(result).toEqual({ ok: true, branch: 'true' });
  });

  it('表达式为假返回 branch=false', () => {
    const result = evalCondition('steps.plan.confidence > 0.9', variables);
    expect(result).toEqual({ ok: true, branch: 'false' });
  });

  it('语法错误时返回 ok=false（而不是静默走 false 分支）', () => {
    // 这是关键行为：写错表达式应该立刻失败，
    // 否则会变成「永远走 false 分支」的隐蔽 bug。
    const result = evalCondition('steps.plan.confidence >', variables);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });

  it('可以在表达式中引用 input', () => {
    const result = evalCondition("input.query == 'x'", variables);
    expect(result).toEqual({ ok: true, branch: 'true' });
  });
});
