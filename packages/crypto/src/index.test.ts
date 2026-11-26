import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  decryptSecret,
  encryptSecret,
  generateApiKey,
  generateOneTimeToken,
  hashToken,
  maskSecret,
  safeEqual,
  secretFingerprint,
  EnvKeyProvider,
  EncryptionError,
} from './index.js';

/**
 * 加密模块的测试重点不是「能加密」，而是**该失败的时候必须失败**：
 *   - 上下文（租户/用途）不匹配 → 必须解密失败
 *   - 密文被篡改 → 必须解密失败
 *   - 主密钥不对 → 必须解密失败
 * 这三条是这个模块存在的全部理由。
 */

const TEST_KEY = randomBytes(32).toString('base64');
const provider = new EnvKeyProvider(TEST_KEY);

const ctx = { tenantId: 'tenant_a', purpose: 'provider-credential' };

describe('encryptSecret / decryptSecret', () => {
  it('往返后得到原文', () => {
    const plaintext = 'sk-proj-abcdefghijklmnop';
    const cipher = encryptSecret(plaintext, ctx, provider);
    expect(decryptSecret(cipher, ctx, provider)).toBe(plaintext);
  });

  it('同一明文每次密文都不同（随机 IV）', () => {
    const a = encryptSecret('same-secret', ctx, provider);
    const b = encryptSecret('same-secret', ctx, provider);
    expect(a).not.toBe(b);
    // 但都能解回同一明文
    expect(decryptSecret(a, ctx, provider)).toBe('same-secret');
    expect(decryptSecret(b, ctx, provider)).toBe('same-secret');
  });

  it('密文是 v1 前缀的 4 段格式', () => {
    const cipher = encryptSecret('x', ctx, provider);
    const parts = cipher.split('.');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe('v1');
  });

  it('租户不匹配时解密失败（AAD 绑定）', () => {
    const cipher = encryptSecret('secret', ctx, provider);
    expect(() => decryptSecret(cipher, { ...ctx, tenantId: 'tenant_b' }, provider)).toThrow(
      EncryptionError,
    );
  });

  it('用途不匹配时解密失败', () => {
    const cipher = encryptSecret('secret', ctx, provider);
    expect(() => decryptSecret(cipher, { ...ctx, purpose: 'webhook-secret' }, provider)).toThrow(
      EncryptionError,
    );
  });

  it('密文被篡改时解密失败', () => {
    const cipher = encryptSecret('secret', ctx, provider);
    const parts = cipher.split('.');
    // 翻转密文段最后一个字符
    const data = parts[3] ?? '';
    const flipped = data.slice(0, -1) + (data.at(-1) === 'A' ? 'B' : 'A');
    const tampered = [parts[0], parts[1], parts[2], flipped].join('.');
    expect(() => decryptSecret(tampered, ctx, provider)).toThrow(EncryptionError);
  });

  it('主密钥不匹配时解密失败', () => {
    const cipher = encryptSecret('secret', ctx, provider);
    const other = new EnvKeyProvider(randomBytes(32).toString('base64'));
    expect(() => decryptSecret(cipher, ctx, other)).toThrow(EncryptionError);
  });

  it('格式非法时给出明确错误而不是崩溃', () => {
    expect(() => decryptSecret('not-a-cipher', ctx, provider)).toThrow(/格式非法/);
    expect(() => decryptSecret('v2.a.b.c', ctx, provider)).toThrow(/不支持的密文版本/);
  });

  it('中文与超长内容都能往返', () => {
    const text = '密钥：' + 'a'.repeat(4000) + '🔑';
    expect(decryptSecret(encryptSecret(text, ctx, provider), ctx, provider)).toBe(text);
  });
});

describe('EnvKeyProvider', () => {
  it('长度不是 32 字节时拒绝构造', () => {
    expect(() => new EnvKeyProvider(randomBytes(16).toString('base64'))).toThrow(/32 字节/);
  });
});

describe('hashToken / safeEqual', () => {
  it('同一输入哈希稳定，不同输入不同', () => {
    expect(hashToken('abc')).toBe(hashToken('abc'));
    expect(hashToken('abc')).not.toBe(hashToken('abd'));
  });

  it('哈希是 64 位十六进制（SHA-256）', () => {
    expect(hashToken('x')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('safeEqual 对相同/不同/长度不一都返回正确结果', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('generateApiKey', () => {
  it('生成带前缀的令牌，且哈希与明文对应', () => {
    const { token, hash, prefix } = generateApiKey();
    expect(token.startsWith('orb_sk_')).toBe(true);
    expect(hash).toBe(hashToken(token));
    expect(prefix.startsWith('orb_sk_')).toBe(true);
    // prefix 只暴露前 6 位密钥字符，不能泄露完整密钥
    expect(prefix.length).toBeLessThan(token.length);
  });

  it('每次生成的令牌都不同', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.token).not.toBe(b.token);
  });
});

describe('generateOneTimeToken', () => {
  it('哈希与明文对应', () => {
    const { token, hash } = generateOneTimeToken();
    expect(hash).toBe(hashToken(token));
    expect(token.length).toBeGreaterThan(30);
  });
});

describe('maskSecret / secretFingerprint', () => {
  it('掩码保留头尾，隐藏中间', () => {
    const masked = maskSecret('sk-1234567890abcdef');
    expect(masked.startsWith('sk-1')).toBe(true);
    expect(masked.includes('•')).toBe(true);
    expect(masked).not.toContain('567890');
  });

  it('短字符串整体打码，不泄露任何字符', () => {
    expect(maskSecret('abc', 4)).toBe('•••');
  });

  it('指纹稳定且长度固定', () => {
    expect(secretFingerprint('secret')).toHaveLength(16);
    expect(secretFingerprint('secret')).toBe(secretFingerprint('secret'));
  });
});