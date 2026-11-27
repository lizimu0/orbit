/**
 * CSV 字段转义。
 *
 * 单独一个文件（而非放在 routes.ts 里）的原因：
 *   routes.ts 会 import 中间件与 cookie 工具链，
 *   进而触发 @orbit/config 的环境变量校验。
 *   这个函数是**安全关键**的纯逻辑，必须能被独立测试，
 *   不该被路由层的依赖污染。
 *
 * ── 两个独立的正确性问题 ──
 *
 * 1. **格式正确性**
 *    逗号/引号/换行没转义会让列错位，导出的审计文件在 Excel 里没法看。
 *
 * 2. **CSV 注入（安全）**
 *    以 = + - @ 开头的单元格会被 Excel 当公式执行。
 *    审计字段（User-Agent 尤其）是**用户可控**的，攻击者可以在 UA 里写
 *    `=cmd|'/c calc'!A0`，合规人员一打开就中招。
 *    这是 OWASP 明确列出的攻击类型，不是理论问题。
 *
 *    防护方式：给危险开头的值加一个前导单引号。
 *    Excel 会把它当纯文本，导入工具也会忽略这个引号。
 */
export function csvEscape(value: string): string {
  // 公式注入防护：这些字符开头会被 Excel 解释为公式
  const needsFormulaGuard = /^[=+\-@\t\r]/.test(value);
  const guarded = needsFormulaGuard ? `'${value}` : value;

  // 标准 CSV 转义：含分隔符、引号或换行时用双引号包裹，内部引号双写
  if (/[",\r\n]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}
