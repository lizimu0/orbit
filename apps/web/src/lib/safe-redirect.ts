/**
 * 登录/注册后的跳转目标校验（防开放重定向）。
 *
 * ── 为什么不能只检查 startsWith('/') ──
 *
 * WHATWG URL 规范把**反斜杠当路径分隔符**：
 *   new URL('/\\evil.com', 'https://orbit.invalid')  →  https://evil.com/
 * （Node 实测确认）
 *
 * 攻击者构造 `?next=/\evil.com`，用户登录成功后直接跳到攻击者域名。
 * 这是经典的钓鱼链路：链接看起来是自家站点，跳转却去外部。
 *
 * 另外 `//evil.com`（协议相对 URL）也必须拒绝。
 *
 * ── 正确做法 ──
 *
 * 用**同源解析**判断：把候选值相对一个无效基准解析，若 origin 变了就丢弃。
 * 这比手写黑名单可靠 —— 黑名单总会漏掉某种编码/解析差异。
 *
 * 同时显式拒绝反斜杠与控制字符：不同浏览器/代理的解析差异可能绕过 origin 检查。
 */

const FALLBACK = '/dashboard';
const BASE = 'https://orbit.invalid';

export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw) return FALLBACK;
  // 必须是站内绝对路径
  if (!raw.startsWith('/')) return FALLBACK;
  /**
   * 拒绝反斜杠与任何控制字符。
   *
   * 不用正则写：lint 规则禁止正则里出现控制字符（可读性差且易误读）。
   * 逐字符判断更明确 —— 反斜杠是路径分隔符歧义的来源，
   * 控制字符则可能在某些代理/浏览器里被剥离后改变解析结果。
   */
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x5c) return FALLBACK; // '\'
    if (code <= 0x1f || code === 0x7f) return FALLBACK; // 控制字符
  }

  try {
    const parsed = new URL(raw, BASE);
    // origin 变化 = 指向外部站点
    if (parsed.origin !== BASE) return FALLBACK;
    // 只返回 path + query + hash，不把 scheme/host 带进 router
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return FALLBACK;
  }
}
