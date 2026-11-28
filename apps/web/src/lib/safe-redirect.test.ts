import { describe, expect, it } from 'vitest';
import { sanitizeNextPath } from './safe-redirect';

/**
 * 开放重定向防护。
 *
 * 这是真实的钓鱼漏洞：`?next=/\evil.com` 在 WHATWG URL 规范下
 * 被解析为 `https://evil.com/`（Node 实测确认），
 * 用户登录成功后直接跳到攻击者域名。
 */
describe('sanitizeNextPath', () => {
  it('正常站内路径原样保留', () => {
    expect(sanitizeNextPath('/dashboard')).toBe('/dashboard');
    expect(sanitizeNextPath('/admin/tenants')).toBe('/admin/tenants');
    expect(sanitizeNextPath('/knowledge?kb=1')).toBe('/knowledge?kb=1');
    expect(sanitizeNextPath('/runs#top')).toBe('/runs#top');
  });

  it('⚠️ 拒绝反斜杠（会跳到外部域名）', () => {
    // new URL('/\\evil.com', base) → https://evil.com/
    expect(sanitizeNextPath('/\\evil.com')).toBe('/dashboard');
    expect(sanitizeNextPath('\\\\evil.com')).toBe('/dashboard');
    // 混在路径中间也拒绝
    expect(sanitizeNextPath('/x\\evil.com')).toBe('/dashboard');
  });

  it('拒绝协议相对 URL（//evil.com）', () => {
    expect(sanitizeNextPath('//evil.com')).toBe('/dashboard');
    expect(sanitizeNextPath('//evil.com/path')).toBe('/dashboard');
  });

  it('拒绝绝对 URL', () => {
    expect(sanitizeNextPath('https://evil.com')).toBe('/dashboard');
    expect(sanitizeNextPath('http://evil.com/x')).toBe('/dashboard');
    expect(sanitizeNextPath('javascript:alert(1)')).toBe('/dashboard');
  });

  it('拒绝控制字符（解析差异可能绕过 origin 检查）', () => {
    expect(sanitizeNextPath('/\u0000evil')).toBe('/dashboard');
    expect(sanitizeNextPath('/\t/evil.com')).toBe('/dashboard');
    expect(sanitizeNextPath('/\u001f')).toBe('/dashboard');
  });

  it('空值与相对路径回落到默认页', () => {
    expect(sanitizeNextPath(null)).toBe('/dashboard');
    expect(sanitizeNextPath(undefined)).toBe('/dashboard');
    expect(sanitizeNextPath('')).toBe('/dashboard');
    expect(sanitizeNextPath('dashboard')).toBe('/dashboard');
  });

  it('编码的反斜杠不会被误解（%5C 是路径的一部分，安全）', () => {
    // %5C 在 URL 里是字面量，不会被当作路径分隔符
    const result = sanitizeNextPath('/%5Cevil.com');
    expect(result).toBe('/%5Cevil.com');
    expect(result.startsWith('/')).toBe(true);
  });
});
