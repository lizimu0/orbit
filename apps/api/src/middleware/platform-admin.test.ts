import { describe, expect, it } from 'vitest';
import { type AdminCheckInput, checkPlatformAdmin } from './platform-admin-check.js';

/**
 * 平台管理员校验的测试。
 *
 * 为什么这个测试最重要：
 *   管理端接口用 withBypass() 关闭了 RLS。
 *   过了这道门就**没有数据库层的保护** —— 一个鉴权漏洞意味着全平台数据泄露。
 *
 * 所以每条约束都必须有明确的反面测试，而不是只测"能通过"。
 */

describe('checkPlatformAdmin：放行的唯一条件', () => {
  it('真实用户 + 无租户上下文 + 是平台管理员 → 放行', () => {
    const result = checkPlatformAdmin({
      userId: 'u-1',
      apiKeyId: null,
      tenantId: null,
      isPlatformAdmin: true,
    });
    expect(result).toEqual({ allowed: true });
  });
});

describe('checkPlatformAdmin：拒绝路径（每一条都是安全边界）', () => {
  const deny = (input: AdminCheckInput, reason: string): void => {
    const result = checkPlatformAdmin(input);
    expect(result.allowed, `应拒绝：${reason}`).toBe(false);
    expect(result.reason, `拒绝原因应为 ${reason}`).toBe(reason);
  };

  it('未认证被拒', () => {
    deny({ userId: null, isPlatformAdmin: true }, 'missing_user');
  });

  it('userId 为空字符串被拒（不只是 null）', () => {
    deny({ userId: '', isPlatformAdmin: true }, 'missing_user');
  });

  it('API Key 认证被拒 —— 即使该 key 属于管理员', () => {
    // 关键：API Key 是长期凭据，不该拥有全平台权限。
    // 即使 isPlatformAdmin=true 也必须拒绝。
    deny({ userId: 'u-admin', apiKeyId: 'key-1', isPlatformAdmin: true }, 'api_key');
  });

  it('带租户上下文的请求被拒 —— 即使操作者是管理员', () => {
    // 平台操作必须是无租户的，否则审计记录会分不清是租户操作还是平台操作
    deny({ userId: 'u-admin', tenantId: 't-1', isPlatformAdmin: true }, 'tenant_context');
  });

  it('普通用户被拒', () => {
    deny({ userId: 'u-normal', isPlatformAdmin: false }, 'not_admin');
  });

  it('isPlatformAdmin 未查库（undefined）被拒 —— 默认拒绝', () => {
    // 关键：默认值必须是拒绝。如果哪天忘了查库传 undefined，
    // 应该是拒绝而不是放行。
    deny({ userId: 'u-1', isPlatformAdmin: undefined }, 'not_admin');
  });

  it('isPlatformAdmin 为 null 被拒', () => {
    deny({ userId: 'u-1', isPlatformAdmin: null as never }, 'not_admin');
  });

  it('isPlatformAdmin 为 "true"（字符串）被拒 —— 不做类型强制转换', () => {
    // 防御性：如果上游传了字符串 'true'，不能因为"看起来像真"就放行
    deny({ userId: 'u-1', isPlatformAdmin: 'true' as never }, 'not_admin');
  });
});

describe('checkPlatformAdmin：拒绝原因的顺序', () => {
  it('未认证优先于其他所有检查', () => {
    // 没有 userId 时，即使带 apiKey 也不该报 api_key 错误
    const result = checkPlatformAdmin({ userId: null, apiKeyId: 'k', tenantId: 't' });
    expect(result.reason).toBe('missing_user');
  });

  it('API Key 检查优先于租户上下文', () => {
    const result = checkPlatformAdmin({
      userId: 'u',
      apiKeyId: 'k',
      tenantId: 't',
      isPlatformAdmin: true,
    });
    expect(result.reason).toBe('api_key');
  });

  it('租户上下文检查优先于 isPlatformAdmin', () => {
    const result = checkPlatformAdmin({
      userId: 'u',
      tenantId: 't',
      isPlatformAdmin: false,
    });
    expect(result.reason).toBe('tenant_context');
  });
});

describe('checkPlatformAdmin：组合穷举', () => {
  /**
   * 穷举所有布尔组合，确认唯一放行的是
   * 「有 userId 且无 apiKeyId 且无 tenantId 且 isPlatformAdmin===true」。
   *
   * 这类穷举能防止未来改动引入意外的放行条件。
   */
  it('只有一种组合被允许', () => {
    const allowed: string[] = [];

    for (const userId of [null, 'u']) {
      for (const apiKeyId of [null, 'k']) {
        for (const tenantId of [null, 't']) {
          for (const isPlatformAdmin of [false, true]) {
            const result = checkPlatformAdmin({ userId, apiKeyId, tenantId, isPlatformAdmin });
            if (result.allowed) {
              allowed.push(
                `userId=${userId},apiKey=${apiKeyId},tenant=${tenantId},admin=${isPlatformAdmin}`,
              );
            }
          }
        }
      }
    }

    expect(allowed).toEqual(['userId=u,apiKey=null,tenant=null,admin=true']);
  });
});
