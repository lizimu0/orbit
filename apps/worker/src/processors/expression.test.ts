import { describe, expect, it } from 'vitest';
import { ExpressionError, evaluateBoolean, evaluateExpression } from './expression.js';

/**
 * 表达式求值测试。
 *
 * 这是一个**安全边界**组件：图定义来自租户输入，求值器必须
 * 既不执行任意代码，也不因恶意输入而崩溃或耗尽 CPU。
 *
 * 所以测试重点分两类：
 *   1. 功能正确性（比较、逻辑、属性访问）
 *   2. 拒绝危险输入（原型链访问、语法炸弹）
 */

const scope = {
  steps: {
    plan: { text: 'plan A', confidence: 0.82, tokens: 120 },
    search: { count: 5, ok: true },
  },
  input: { query: '退款政策', userId: 'u1' },
  vars: { threshold: 0.7, flag: false },
};

describe('字面量', () => {
  it('数字、字符串、布尔、null', () => {
    expect(evaluateExpression('42')).toBe(42);
    expect(evaluateExpression('3.14')).toBe(3.14);
    expect(evaluateExpression("'hello'")).toBe('hello');
    expect(evaluateExpression('"双引号"')).toBe('双引号');
    expect(evaluateExpression('true')).toBe(true);
    expect(evaluateExpression('false')).toBe(false);
    expect(evaluateExpression('null')).toBeNull();
  });

  it('字符串转义', () => {
    expect(evaluateExpression("'a\\'b'")).toBe("a'b");
    expect(evaluateExpression("'line\\nbreak'")).toBe('line\nbreak');
  });
});

describe('变量与属性访问', () => {
  it('顶层变量', () => {
    expect(evaluateExpression('input', scope)).toEqual(scope.input);
  });

  it('点号访问链', () => {
    expect(evaluateExpression('steps.plan.confidence', scope)).toBe(0.82);
    expect(evaluateExpression('steps.plan.text', scope)).toBe('plan A');
  });

  it('方括号访问', () => {
    expect(evaluateExpression("steps['plan']['confidence']", scope)).toBe(0.82);
    expect(evaluateExpression("steps['search']['count']", scope)).toBe(5);
  });

  it('混合访问', () => {
    expect(evaluateExpression("steps['plan'].confidence", scope)).toBe(0.82);
  });

  it('不存在的变量返回 undefined（不抛错）', () => {
    expect(evaluateExpression('nonexistent', scope)).toBeUndefined();
    expect(evaluateExpression('steps.missing.deep', scope)).toBeUndefined();
  });

  it('对 null 取属性返回 undefined（不崩溃）', () => {
    expect(evaluateExpression('vars.nothing.deeper', scope)).toBeUndefined();
  });
});

describe('比较运算', () => {
  it('数值比较', () => {
    expect(evaluateExpression('steps.plan.confidence > 0.7', scope)).toBe(true);
    expect(evaluateExpression('steps.plan.confidence > 0.9', scope)).toBe(false);
    expect(evaluateExpression('steps.plan.tokens >= 120', scope)).toBe(true);
    expect(evaluateExpression('steps.plan.tokens <= 119', scope)).toBe(false);
    expect(evaluateExpression('steps.plan.tokens < 200', scope)).toBe(true);
  });

  it('等值比较（严格）', () => {
    expect(evaluateExpression("steps.plan.text == 'plan A'", scope)).toBe(true);
    expect(evaluateExpression("steps.plan.text == 'plan B'", scope)).toBe(false);
    expect(evaluateExpression('steps.search.ok == true', scope)).toBe(true);
  });

  it('不等比较', () => {
    expect(evaluateExpression("steps.plan.text != 'plan B'", scope)).toBe(true);
  });

  it('字符串数字与数字比较（图定义里常见的类型不严谨）', () => {
    expect(evaluateExpression("'5' > 3")).toBe(true);
    expect(evaluateExpression('vars.threshold >= 0.7', scope)).toBe(true);
  });

  it('无法转数字时所有大小比较都不成立', () => {
    expect(evaluateExpression("'abc' > 1")).toBe(false);
    expect(evaluateExpression("'abc' < 1")).toBe(false);
  });
});

describe('逻辑运算', () => {
  it('与、或', () => {
    expect(evaluateExpression('true && true')).toBe(true);
    expect(evaluateExpression('true && false')).toBe(false);
    expect(evaluateExpression('false || true')).toBe(true);
    expect(evaluateExpression('false || false')).toBe(false);
  });

  it('取反', () => {
    expect(evaluateExpression('!false')).toBe(true);
    expect(evaluateExpression('!true')).toBe(false);
    expect(evaluateExpression('!(1 > 2)')).toBe(true);
  });

  it('组合表达式', () => {
    expect(evaluateExpression('steps.plan.confidence > 0.7 && steps.search.count > 3', scope)).toBe(
      true,
    );
    expect(evaluateExpression('steps.plan.confidence < 0.7 || steps.search.count > 3', scope)).toBe(
      true,
    );
  });

  it('括号改变优先级', () => {
    expect(evaluateExpression('true || false && false')).toBe(true);
    expect(evaluateExpression('(true || false) && false')).toBe(false);
  });

  it('变量作为真值判断', () => {
    expect(evaluateExpression('vars.flag', scope)).toBe(false);
    expect(evaluateExpression('!vars.flag', scope)).toBe(true);
    expect(evaluateBoolean('steps.search.ok', scope)).toBe(true);
  });
});

describe('安全边界：必须拒绝危险输入', () => {
  it('禁止访问 __proto__', () => {
    expect(() => evaluateExpression('steps.__proto__', scope)).toThrow(/禁止访问敏感属性/);
  });

  it('禁止访问 constructor', () => {
    expect(() => evaluateExpression('steps.constructor', scope)).toThrow(/禁止访问敏感属性/);
  });

  it('禁止通过方括号绕过', () => {
    expect(() => evaluateExpression("steps['constructor']", scope)).toThrow(/禁止访问敏感属性/);
  });

  it('不支持函数调用（避免执行任意代码）', () => {
    expect(() => evaluateExpression('alert(1)')).toThrow(ExpressionError);
    expect(() => evaluateExpression('input.query.toUpperCase()')).toThrow(ExpressionError);
  });

  it('不支持赋值', () => {
    expect(() => evaluateExpression('x = 1')).toThrow(ExpressionError);
  });

  it('不支持模板字符串', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试输入本身就是模板字符串源码，必须保持字面量。
    expect(() => evaluateExpression('`${x}`')).toThrow(ExpressionError);
  });

  it('不支持数组/对象字面量', () => {
    expect(() => evaluateExpression('[1,2,3]')).toThrow(ExpressionError);
    expect(() => evaluateExpression('{a:1}')).toThrow(ExpressionError);
  });

  it('超长表达式被拒绝（防解析炸弹）', () => {
    expect(() => evaluateExpression(`${'1+'.repeat(2000)}1`)).toThrow(/过长/);
  });

  it('空表达式报错', () => {
    expect(() => evaluateExpression('')).toThrow(/为空/);
    expect(() => evaluateExpression('   ')).toThrow(/为空/);
  });

  it('语法错误给出明确信息', () => {
    expect(() => evaluateExpression('1 >')).toThrow(ExpressionError);
    expect(() => evaluateExpression('(1 > 2')).toThrow(ExpressionError);
    expect(() => evaluateExpression("'unclosed")).toThrow(/未闭合/);
  });

  it('不执行全局对象访问（如 process / globalThis）', () => {
    // 这些标识符在 scope 里不存在 → 返回 undefined，而不是访问真实全局
    expect(evaluateExpression('process')).toBeUndefined();
    expect(evaluateExpression('globalThis')).toBeUndefined();
    expect(evaluateExpression('require')).toBeUndefined();
  });
});

describe('实际场景：condition 节点的典型表达式', () => {
  it('置信度不足时走搜索分支', () => {
    const low = { steps: { plan: { confidence: 0.4 } } };
    expect(evaluateExpression('steps.plan.confidence > 0.7', low)).toBe(false);
    expect(evaluateExpression('steps.plan.confidence > 0.7', scope)).toBe(true);
  });

  it('多个条件组合', () => {
    const expr = 'steps.plan.confidence > 0.7 && steps.search.count > 3';
    expect(evaluateExpression(expr, scope)).toBe(true);

    const noSearch = { steps: { plan: { confidence: 0.9 }, search: { count: 0 } } };
    expect(evaluateExpression(expr, noSearch)).toBe(false);
  });

  it('字段缺失时条件为 false（而不是让 run 失败）', () => {
    // 这是重要行为：可选输出缺失不应该让整个 run 崩溃
    const partial = { steps: { plan: {} } };
    expect(() => evaluateExpression('steps.plan.confidence > 0.7', partial)).not.toThrow();
    expect(evaluateExpression('steps.plan.confidence > 0.7', partial)).toBe(false);
  });
});
