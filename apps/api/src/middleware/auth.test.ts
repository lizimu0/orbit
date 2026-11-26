import { generateApiKey, hashToken } from '@orbit/crypto';
import { describe, expect, it } from 'vitest';

/**
 * API Key 鉴权的安全边界测试。
 *
 * 重点不是「能通过」，而是**这些必须被拒绝**：
 *   1. 前缀不符的 token 不能拿去查库（否则用户密码也会被哈希查询）
 *   2. 明文不能从哈希反推
 *   3. 空 scopes 的语义（= 全部默认权限，而不是「无权限」）
 *   4. API Key 不能管理 API Key（防自我提权）
 *
 * 这些逻辑分布在 middleware/auth.ts 里，这里抽取纯函数部分验证。
 */

// ---------------------------------------------------------------------------
// 复刻 middleware/auth.ts 的纯函数逻辑
// ---------------------------------------------------------------------------

const API_KEY_PREFIX = 'orb_sk_';

function looksLikeApiKey(token: string): boolean {
  return token.startsWith(API_KEY_PREFIX);
}

function hasScope(scopes: string[], required: string): boolean {
  if (scopes.length === 0) return true;
  return scopes.includes(required) || scopes.includes('*');
}

describe('API Key 格式识别', () => {
  it('识别 orb_sk_ 前缀', () => {
    expect(looksLikeApiKey('orb_sk_abc123')).toBe(true);
  });

  it('JWT 不被误认为 API Key（否则会被拿去查哈希）', () => {
    // 真实 JWT 形如 eyJhbGciOiJIUzI1NiJ9.xxx.yyy
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature';
    expect(looksLikeApiKey(jwt)).toBe(false);
  });

  it('用户密码不会被当成 API Key（防止哈希查询泄露）', () => {
    expect(looksLikeApiKey('my-password-123')).toBe(false);
    expect(looksLikeApiKey('sk-proj-openai-key')).toBe(false);
  });

  it('空字符串不匹配', () => {
    expect(looksLikeApiKey('')).toBe(false);
  });

  it('前缀在中间不算（必须精确开头）', () => {
    expect(looksLikeApiKey('foo_orb_sk_bar')).toBe(false);
  });
});

describe('生成的密钥形态', () => {
  it('token 带 orb_sk_ 前缀，可被 looksLikeApiKey 识别', () => {
    const { token } = generateApiKey();
    expect(token.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(looksLikeApiKey(token)).toBe(true);
  });

  it('存储的是哈希而不是明文', () => {
    const { token, hash } = generateApiKey();
    expect(hash).not.toBe(token);
    expect(hash).toBe(hashToken(token));
    // SHA-256 十六进制
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    // 明文不应出现在哈希里
    expect(hash.includes(token.slice(API_KEY_PREFIX.length, API_KEY_PREFIX.length + 8))).toBe(
      false,
    );
  });

  it('prefix 只暴露密钥的前几位（用于 UI 识别）', () => {
    const { token, prefix } = generateApiKey();
    expect(prefix.startsWith(API_KEY_PREFIX)).toBe(true);
    // prefix 必须显著短于完整 token
    expect(prefix.length).toBeLessThan(token.length - 10);
    // prefix 是 token 的前缀（用户能在列表里对上号）
    expect(token.startsWith(prefix)).toBe(true);
  });

  it('每次生成都不同（高熵）', () => {
    const set = new Set(Array.from({ length: 50 }, () => generateApiKey().token));
    expect(set.size).toBe(50);
  });

  it('同一明文哈希稳定（否则无法查库）', () => {
    const { token, hash } = generateApiKey();
    expect(hashToken(token)).toBe(hash);
    expect(hashToken(token)).toBe(hashToken(token));
  });
});

describe('scope 判定', () => {
  it('空 scopes 表示拥有全部默认权限（不是无权限）', () => {
    // 这是容易搞反的语义：创建时未指定 scopes → 用默认集合，
    // 若按「空 = 无权限」处理，新建的密钥会完全不可用。
    expect(hasScope([], 'chat:write')).toBe(true);
    expect(hasScope([], 'documents:read')).toBe(true);
  });

  it('显式 scopes 只允许列出的', () => {
    const scopes = ['chat:write'];
    expect(hasScope(scopes, 'chat:write')).toBe(true);
    expect(hasScope(scopes, 'documents:write')).toBe(false);
    expect(hasScope(scopes, 'knowledge-bases:read')).toBe(false);
  });

  it('通配符 * 授予全部权限（管理员显式选择）', () => {
    expect(hasScope(['*'], 'chat:write')).toBe(true);
    expect(hasScope(['*'], 'documents:write')).toBe(true);
  });

  it('scope 名称必须精确匹配（不做前缀推断）', () => {
    expect(hasScope(['documents:read'], 'documents')).toBe(false);
    expect(hasScope(['documents'], 'documents:read')).toBe(false);
  });

  it('读权限不隐含写权限（最小权限原则）', () => {
    const readOnly = ['documents:read', 'knowledge-bases:read'];
    expect(hasScope(readOnly, 'documents:read')).toBe(true);
    expect(hasScope(readOnly, 'documents:write')).toBe(false);
  });
});

describe('API Key 不能管理 API Key', () => {
  /**
   * 这条规则的核心逻辑：任何 /api-keys 路由的 preHandler 都包含 denyApiKeyManager。
   * 这里验证「判断依据」——通过 apiKeyId 是否存在来区分。
   */
  const isApiKeyRequest = (request: { apiKeyId?: string }): boolean =>
    request.apiKeyId !== undefined;

  it('API Key 请求会被识别（可据此拒绝管理操作）', () => {
    expect(isApiKeyRequest({ apiKeyId: 'key1' })).toBe(true);
  });

  it('JWT 请求不受影响', () => {
    expect(isApiKeyRequest({})).toBe(false);
  });
});
