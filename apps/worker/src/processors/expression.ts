/**
 * 受限表达式求值器。
 *
 * 为什么自己写而不是用 `eval` / `new Function`：
 *   图定义来自用户输入（租户通过 API 提交），`eval` 等于把服务器交给租户。
 *   即使有沙箱，恶意表达式也能耗尽 CPU（while(true)）或读取全局对象。
 *
 * 为什么不用第三方引擎（如 expr-eval / jsonata）：
 *   我们只需要「比较 + 布尔组合 + 变量引用」这一小撮能力。
 *   引入通用表达式语言会让「支持的语法」变成不可控面，而且体积不小。
 *
 * 支持的语法（刻意保持极小）：
 *   - 变量引用：   steps.plan.text  /  input.query  /  vars.x
 *   - 字面量：    数字、'字符串'、"字符串"、true、false、null
 *   - 比较：      == != > >= < <=
 *   - 逻辑：      && || !
 *   - 括号：      ( )
 *   - 属性访问：  .key  /  ['key']
 *
 * 不支持（明确报错，而不是静默返回 false）：
 *   - 函数调用、赋值、自增、正则、模板字符串
 *   - 数组/对象字面量
 */

export type EvalScope = Record<string, unknown>;

export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressionError';
  }
}

type TokenType =
  | 'number'
  | 'string'
  | 'boolean'
  | 'null'
  | 'identifier'
  | 'operator'
  | 'punct'
  | 'eof';

interface Token {
  type: TokenType;
  value: string;
  position: number;
}

/** 允许的运算符，按最长匹配优先排序 */
const OPERATORS = ['===', '!==', '==', '!=', '>=', '<=', '&&', '||', '>', '<', '!'] as const;

interface ScanResult {
  token: Token;
  next: number;
}

/** 数字（不支持负数：负号由一元运算符处理会引入复杂度，yaml 里写 0-1 即可） */
function scanNumber(source: string, start: number): ScanResult {
  let index = start;
  let value = '';
  while (index < source.length && /[\d.]/.test(source[index] as string)) {
    value += source[index];
    index += 1;
  }
  if (Number.isNaN(Number(value))) {
    throw new ExpressionError(`数字格式非法：${value}`);
  }
  return { token: { type: 'number', value, position: index }, next: index };
}

/** 字符串（单引号或双引号，不支持转义以外的复杂形式） */
function scanString(source: string, start: number): ScanResult {
  const quote = source[start] as string;
  let index = start + 1;
  let value = '';
  let closed = false;
  while (index < source.length) {
    const current = source[index] as string;
    if (current === '\\' && index + 1 < source.length) {
      const next = source[index + 1] as string;
      value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
      index += 2;
      continue;
    }
    if (current === quote) {
      closed = true;
      index += 1;
      break;
    }
    value += current;
    index += 1;
  }
  if (!closed) throw new ExpressionError('字符串未闭合');
  return { token: { type: 'string', value, position: index }, next: index };
}

/** 标识符 / 关键字 */
function scanIdentifier(source: string, start: number): ScanResult {
  let index = start;
  let value = '';
  while (index < source.length && /[A-Za-z0-9_$]/.test(source[index] as string)) {
    value += source[index];
    index += 1;
  }
  const type =
    value === 'true' || value === 'false' ? 'boolean' : value === 'null' ? 'null' : 'identifier';
  return { token: { type, value, position: index }, next: index };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < source.length) {
    const char = source[index] as string;

    // 空白
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (/\d/.test(char)) {
      const scanned = scanNumber(source, index);
      tokens.push(scanned.token);
      index = scanned.next;
      continue;
    }

    if (char === "'" || char === '"') {
      const scanned = scanString(source, index);
      tokens.push(scanned.token);
      index = scanned.next;
      continue;
    }

    if (/[A-Za-z_$]/.test(char)) {
      const scanned = scanIdentifier(source, index);
      tokens.push(scanned.token);
      index = scanned.next;
      continue;
    }

    // 运算符（最长匹配）
    const rest = source.slice(index);
    const matched = OPERATORS.find((op) => rest.startsWith(op));
    if (matched) {
      tokens.push({ type: 'operator', value: matched, position: index });
      index += matched.length;
      continue;
    }

    // 标点
    if ('()[].,'.includes(char)) {
      tokens.push({ type: 'punct', value: char, position: index });
      index += 1;
      continue;
    }

    throw new ExpressionError(`无法识别的字符：${JSON.stringify(char)}（位置 ${index}）`);
  }

  tokens.push({ type: 'eof', value: '', position: index });
  return tokens;
}

// ---------------------------------------------------------------------------
// 递归下降解析 + 求值（边解析边求值，不建 AST）
// ---------------------------------------------------------------------------

class Evaluator {
  private readonly tokens: Token[];
  private readonly scope: EvalScope;
  private cursor = 0;

  constructor(tokens: Token[], scope: EvalScope) {
    this.tokens = tokens;
    this.scope = scope;
  }

  private peek(): Token {
    return this.tokens[this.cursor] ?? { type: 'eof', value: '', position: -1 };
  }

  private next(): Token {
    const token = this.peek();
    this.cursor += 1;
    return token;
  }

  private expect(value: string): void {
    const token = this.next();
    if (token.value !== value) {
      throw new ExpressionError(`期望 "${value}"，实际得到 ${JSON.stringify(token.value)}`);
    }
  }

  /** 入口：表达式 → 任意值 */
  evaluate(): unknown {
    const result = this.parseOr();
    if (this.peek().type !== 'eof') {
      throw new ExpressionError(`表达式末尾有多余内容：${JSON.stringify(this.peek().value)}`);
    }
    return result;
  }

  private parseOr(): unknown {
    let left = this.parseAnd();
    while (this.peek().value === '||') {
      this.next();
      const right = this.parseAnd();
      // 短路：左侧为真时右侧不求值（但这里已经求了，因为表达式无副作用，可接受）
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseComparison();
    while (this.peek().value === '&&') {
      this.next();
      const right = this.parseComparison();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  private parseComparison(): unknown {
    const left = this.parseUnary();
    const operator = this.peek();
    if (
      operator.type === 'operator' &&
      ['==', '!=', '===', '!==', '>', '>=', '<', '<='].includes(operator.value)
    ) {
      this.next();
      const right = this.parseUnary();
      return compare(left, right, operator.value);
    }
    return left;
  }

  private parseUnary(): unknown {
    const token = this.peek();
    if (token.type === 'operator' && token.value === '!') {
      this.next();
      return !this.parseUnary();
    }
    return this.parsePostfix();
  }

  /** 处理 a.b.c 与 a['b'] 这类访问链 */
  private parsePostfix(): unknown {
    let value = this.parsePrimary();

    while (true) {
      const token = this.peek();
      if (token.type === 'punct' && token.value === '.') {
        this.next();
        const key = this.next();
        if (key.type !== 'identifier') {
          throw new ExpressionError(`属性访问后期望标识符，得到 ${JSON.stringify(key.value)}`);
        }
        value = accessProperty(value, key.value);
        continue;
      }
      if (token.type === 'punct' && token.value === '[') {
        this.next();
        const key = this.parseOr();
        this.expect(']');
        value = accessProperty(value, String(key));
        continue;
      }
      break;
    }

    return value;
  }

  private parsePrimary(): unknown {
    const token = this.next();

    if (token.type === 'number') return Number(token.value);
    if (token.type === 'string') return token.value;
    if (token.type === 'boolean') return token.value === 'true';
    if (token.type === 'null') return null;

    if (token.type === 'identifier') {
      // 只允许访问 root scope 的顶层键；未知变量返回 undefined 而非抛错，
      // 这样「可选字段缺失」不会让整个 run 失败（由比较运算自然得出 false）
      return this.scope[token.value];
    }

    if (token.type === 'punct' && token.value === '(') {
      const inner = this.parseOr();
      this.expect(')');
      return inner;
    }

    throw new ExpressionError(`无法作为表达式起始的 token：${JSON.stringify(token.value)}`);
  }
}

/**
 * 属性访问：缺失时返回 undefined。
 *
 * 为什么不是抛错：图定义里常写 `steps.opt.output.score > 0.5`，
 * 而 opt 节点可能没有输出。抛错会让「可选字段」变成必须字段。
 */
function accessProperty(value: unknown, key: string): unknown {
  // 禁止原型链访问：防止 `x.constructor.prototype` 这类逃逸
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    throw new ExpressionError(`禁止访问敏感属性：${key}`);
  }
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  return (value as Record<string, unknown>)[key];
}

function compare(left: unknown, right: unknown, operator: string): boolean {
  switch (operator) {
    case '==':
    case '===':
      return left === right;
    case '!=':
    case '!==':
      return left !== right;
    case '>':
      return asNumber(left) > asNumber(right);
    case '>=':
      return asNumber(left) >= asNumber(right);
    case '<':
      return asNumber(left) < asNumber(right);
    case '<=':
      return asNumber(left) <= asNumber(right);
    default:
      throw new ExpressionError(`不支持的运算符：${operator}`);
  }
}

/**
 * 数字比较。
 *
 * 两边的字符串若能转数字则转（`steps.x.count > 5` 这类常见写法，
 * count 可能被存成字符串）。转不了时返回 NaN，所有比较都不成立——
 * 这比抛错更宽容，且行为可预期。
 */
function asNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  return Number.NaN;
}

/**
 * 求值入口。
 *
 * @throws ExpressionError 语法错误、非法属性访问
 */
export function evaluateExpression(expression: string, scope: EvalScope = {}): unknown {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    throw new ExpressionError('表达式为空');
  }
  // 长度上限：防止超长表达式拖慢解析
  if (trimmed.length > 2000) {
    throw new ExpressionError(`表达式过长（${trimmed.length} 字符，上限 2000）`);
  }

  const tokens = tokenize(trimmed);
  return new Evaluator(tokens, scope).evaluate();
}

/**
 * 求布尔值。
 *
 * 供 condition 节点使用：表达式结果按 JS truthiness 转换。
 * 语法错误会抛出——调用方应把它转成节点失败（而不是默默走 false 分支）。
 */
export function evaluateBoolean(expression: string, scope: EvalScope = {}): boolean {
  return Boolean(evaluateExpression(expression, scope));
}
