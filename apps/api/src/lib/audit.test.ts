import { describe, expect, it } from 'vitest';
import { AUDIT_ACTIONS, sanitizeForAudit } from './audit.js';

/**
 * 审计脱敏测试。
 *
 * 这是**安全关键**的测试：审计日志长期保留、常被导出给第三方审计。
 * 一处疏忽（比如把 request.body 整个记进去）就会把明文密钥永久留在库里，
 * 且无法"撤销"——只能清理数据库。
 *
 * 所以脱敏的边界必须被穷尽测试。
 */

describe('sanitizeForAudit：敏感字段', () => {
  it('密码字段被脱敏', () => {
    const result = sanitizeForAudit({ email: 'a@b.com', password: 'hunter2' });
    expect(result).toEqual({ email: 'a@b.com', password: '[已脱敏]' });
  });

  it('各类 token 字段被脱敏', () => {
    const result = sanitizeForAudit({
      accessToken: 'eyJ...',
      refreshToken: 'eyJ...',
      token: 'orb_sk_xxx',
    });
    expect(result).toEqual({
      accessToken: '[已脱敏]',
      refreshToken: '[已脱敏]',
      token: '[已脱敏]',
    });
  });

  it('大小写与分隔符都不敏感（camelCase / snake_case / kebab-case 全拦）', () => {
    // 这条曾是真的缺口：只做小写比较时 access_token 会漏网，
    // 而 JSON 里 snake_case 是很常见的写法。
    const result = sanitizeForAudit({
      AccessToken: 'a',
      ACCESSTOKEN: 'b',
      access_token: 'c',
      'access-token': 'd',
      client_secret: 'e',
    });
    expect(result).toEqual({
      AccessToken: '[已脱敏]',
      ACCESSTOKEN: '[已脱敏]',
      access_token: '[已脱敏]',
      'access-token': '[已脱敏]',
      client_secret: '[已脱敏]',
    });
  });

  it('webhook secret 被脱敏', () => {
    const result = sanitizeForAudit({ secret: 'whsec_xxx', secretCipher: 'v1.xxx' });
    expect(result).toEqual({ secret: '[已脱敏]', secretCipher: '[已脱敏]' });
  });

  it('API Key 哈希被脱敏', () => {
    const result = sanitizeForAudit({ keyHash: 'abc123', prefix: 'orb_sk_ABC' });
    expect(result).toEqual({ keyHash: '[已脱敏]', prefix: 'orb_sk_ABC' });
  });

  it('嵌套对象里的敏感字段也被脱敏', () => {
    const result = sanitizeForAudit({
      user: { email: 'a@b.com', password: 'x' },
      meta: { credentials: { token: 'y' } },
    });
    expect(result).toEqual({
      user: { email: 'a@b.com', password: '[已脱敏]' },
      meta: { credentials: { token: '[已脱敏]' } },
    });
  });

  it('数组里的对象也被脱敏（常见疏漏点）', () => {
    const result = sanitizeForAudit({
      keys: [
        { name: 'k1', token: 'secret1' },
        { name: 'k2', token: 'secret2' },
      ],
    });
    expect(result).toEqual({
      keys: [
        { name: 'k1', token: '[已脱敏]' },
        { name: 'k2', token: '[已脱敏]' },
      ],
    });
  });
});

describe('sanitizeForAudit：容量保护', () => {
  it('超长字符串被截断（防撑爆审计表）', () => {
    const long = 'x'.repeat(2000);
    const result = sanitizeForAudit({ content: long }) as { content: string };
    expect(result.content.length).toBeLessThan(600);
    expect(result.content).toContain('截断');
  });

  it('超长数组被截断', () => {
    const result = sanitizeForAudit({ items: Array.from({ length: 500 }, (_, i) => i) }) as {
      items: unknown[];
    };
    expect(result.items.length).toBeLessThanOrEqual(50);
  });

  it('深层嵌套被限制（防栈溢出）', () => {
    // 构造 10 层嵌套
    let deep: Record<string, unknown> = { value: 'leaf' };
    for (let i = 0; i < 10; i += 1) deep = { nested: deep };

    const result = sanitizeForAudit(deep);
    // 不应抛错，且应有深度限制标记
    expect(JSON.stringify(result)).toContain('深度超限');
  });

  it('循环引用不导致崩溃', () => {
    const obj: Record<string, unknown> = { name: 'x' };
    obj.self = obj;
    // 深度限制会截断循环（不是真正的循环检测，但足以防崩溃）
    expect(() => sanitizeForAudit(obj)).not.toThrow();
  });
});

describe('sanitizeForAudit：普通数据保持不变', () => {
  it('普通字段原样保留（审计价值在于看到实际值）', () => {
    const result = sanitizeForAudit({
      email: 'user@example.com',
      role: 'ADMIN',
      count: 42,
      active: true,
      note: null,
    });
    expect(result).toEqual({
      email: 'user@example.com',
      role: 'ADMIN',
      count: 42,
      active: true,
      note: null,
    });
  });

  it('null / undefined 原样返回', () => {
    expect(sanitizeForAudit(null)).toBeNull();
    expect(sanitizeForAudit(undefined)).toBeUndefined();
  });

  it('原始类型原样返回', () => {
    expect(sanitizeForAudit('text')).toBe('text');
    expect(sanitizeForAudit(123)).toBe(123);
    expect(sanitizeForAudit(false)).toBe(false);
  });
});

describe('AUDIT_ACTIONS：命名规范', () => {
  it('所有 action 使用 <资源>.<动作> 的点分格式', () => {
    for (const [key, value] of Object.entries(AUDIT_ACTIONS)) {
      expect(value, `${key} 的格式应符合 resource.action`).toMatch(/^[a-z_]+\.[a-z_.]+$/);
    }
  });

  it('action 值唯一（避免两条不同操作记成同一个）', () => {
    const values = Object.values(AUDIT_ACTIONS);
    expect(new Set(values).size).toBe(values.length);
  });

  it('覆盖了核心安全操作', () => {
    // 这些是合规审计的最低要求
    const required = [
      AUDIT_ACTIONS.AUTH_LOGIN_SUCCEEDED,
      AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      AUDIT_ACTIONS.API_KEY_CREATED,
      AUDIT_ACTIONS.API_KEY_REVOKED,
      AUDIT_ACTIONS.WEBHOOK_CREATED,
      AUDIT_ACTIONS.MEMBER_ROLE_CHANGED,
    ];
    for (const action of required) {
      expect(Object.values(AUDIT_ACTIONS)).toContain(action);
    }
  });
});
