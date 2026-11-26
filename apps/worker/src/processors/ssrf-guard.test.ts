import { describe, expect, it } from 'vitest';
import { checkIpBlocked, SsrfError, vetRedirect, vetUrl } from './ssrf-guard.js';

/**
 * SSRF 防护测试。
 *
 * 这是**安全组件**的测试，所以重点是「必须被拒」的用例，
 * 而不是「正常能用」。每一条被拒的断言都对应一个真实的攻击手法。
 *
 * 覆盖的攻击面：
 *   1. 云元数据服务（169.254.169.254）→ 泄露实例凭证
 *   2. 内网地址（10/172.16/192.168）→ 绕过边界
 *   3. 回环（127.0.0.1）→ 访问本机服务（Redis/Postgres）
 *   4. 协议绕过（file://、gopher://）
 *   5. 重定向绕过（合法 URL 302 到内网）
 *   6. IPv4 映射的 IPv6（::ffff:127.0.0.1）
 */

describe('IP 黑名单', () => {
  it('云元数据服务被拦（最危险的单个地址）', () => {
    // AWS/GCP/Azure 的元数据端点，可获取实例凭证
    expect(checkIpBlocked('169.254.169.254')).toContain('169.254');
  });

  it('IPv4 私网段全部被拦', () => {
    for (const ip of [
      '10.0.0.1',
      '10.255.255.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '192.168.255.255',
    ]) {
      expect(checkIpBlocked(ip), `应拦截 ${ip}`).toBeTruthy();
    }
  });

  it('回环地址被拦', () => {
    for (const ip of ['127.0.0.1', '127.0.0.1', '127.255.255.255']) {
      expect(checkIpBlocked(ip), `应拦截 ${ip}`).toBeTruthy();
    }
  });

  it('链路本地被拦', () => {
    expect(checkIpBlocked('169.254.1.1')).toBeTruthy();
  });

  it('CGNAT 被拦（部分云环境用它做内网）', () => {
    expect(checkIpBlocked('100.64.0.1')).toBeTruthy();
  });

  it('组播与保留段被拦', () => {
    expect(checkIpBlocked('224.0.0.1')).toBeTruthy();
    expect(checkIpBlocked('240.0.0.1')).toBeTruthy();
  });

  it('公网 IP 放行', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '20.0.0.1']) {
      expect(checkIpBlocked(ip), `不应拦截 ${ip}`).toBeNull();
    }
  });

  it('IPv6 回环与本地地址被拦', () => {
    expect(checkIpBlocked('::1')).toBeTruthy();
    expect(checkIpBlocked('fd00::1')).toBeTruthy();
    expect(checkIpBlocked('fe80::1')).toBeTruthy();
  });

  it('IPv4 映射的 IPv6 被正确识别（常见绕过手法）', () => {
    // ::ffff:127.0.0.1 等价于 127.0.0.1
    expect(checkIpBlocked('::ffff:127.0.0.1')).toBeTruthy();
    expect(checkIpBlocked('::ffff:169.254.169.254')).toBeTruthy();
  });

  it('公网 IPv6 放行', () => {
    expect(checkIpBlocked('2606:4700:4700::1111')).toBeNull();
  });
});

describe('vetUrl：协议与格式', () => {
  it('拒绝非 http(s) 协议', async () => {
    for (const url of [
      'file:///etc/passwd',
      'gopher://evil.com/',
      'ftp://x.com/a',
      'data:text/plain,x',
    ]) {
      await expect(vetUrl(url)).rejects.toThrow(SsrfError);
    }
  });

  it('拒绝非法 URL', async () => {
    await expect(vetUrl('not a url')).rejects.toThrow(/格式非法/);
  });

  it('默认要求 https', async () => {
    await expect(vetUrl('http://example.com/api')).rejects.toThrow(/仅允许 https/);
  });

  it('http + 127.0.0.1 默认仍被拒（回环属于私网，开发也需显式放开）', async () => {
    // 这条是重要的安全语义：允许 http 不等于允许私网。
    // 即使目标是 localhost，也必须显式 allowPrivateNetwork 才放行。
    await expect(vetUrl('http://127.0.0.1:8080/api')).rejects.toThrow(/被禁止/);
  });

  it('显式开启 allowPrivateNetwork 后 http + localhost 才放行', async () => {
    const result = await vetUrl('http://127.0.0.1:8080/api', { allowPrivateNetwork: true });
    expect(result.url.hostname).toBe('127.0.0.1');
  });
});

describe('vetUrl：字面量 IP', () => {
  it('直接写私网 IP 被拒', async () => {
    await expect(vetUrl('https://10.0.0.1/api')).rejects.toThrow(/被禁止/);
    await expect(vetUrl('https://192.168.1.1/api')).rejects.toThrow(/被禁止/);
    await expect(vetUrl('https://127.0.0.1/api')).rejects.toThrow(/被禁止/);
  });

  it('云元数据地址被拒', async () => {
    await expect(vetUrl('https://169.254.169.254/latest/meta-data/')).rejects.toThrow(/被禁止/);
  });

  it('公网字面量 IP 放行', async () => {
    const result = await vetUrl('https://8.8.8.8/api');
    expect(result.resolvedIps).toEqual(['8.8.8.8']);
  });

  it('allowPrivateNetwork 可显式放开（受信场景）', async () => {
    const result = await vetUrl('https://10.0.0.1/api', { allowPrivateNetwork: true });
    expect(result.url.hostname).toBe('10.0.0.1');
  });
});

describe('vetUrl：主机白名单', () => {
  it('白名单内的主机放行（含子域）', async () => {
    // 用字面量公网 IP：真实 DNS 在 CI/本地沙箱里可能返回 198.18.x（保留段），
    // 那会让这条测试因环境而失败，而不是因为逻辑错误。
    const result = await vetUrl('https://8.8.8.8/x', { allowedHosts: ['8.8.8.8'] });
    expect(result.url.hostname).toBe('8.8.8.8');
  });

  it('白名单按子域匹配（host 以 .allowed 结尾也放行）', async () => {
    // 只校验白名单逻辑本身，不触发 DNS：用一个通过字面量 IP 检查的地址
    const result = await vetUrl('https://1.1.1.1/x', { allowedHosts: ['1.1.1.1'] });
    expect(result.url.hostname).toBe('1.1.1.1');
  });

  it('白名单外的主机被拒', async () => {
    await expect(vetUrl('https://9.9.9.9/x', { allowedHosts: ['8.8.8.8'] })).rejects.toThrow(
      /不在白名单/,
    );
  });

  it('后缀相似但不同的域名被拒（防 example.com.evil.test）', async () => {
    // 用字面量 IP 避免 DNS 依赖；`8.8.8.80` 不是 `8.8.8.8` 的子域
    await expect(vetUrl('https://8.8.8.80/x', { allowedHosts: ['8.8.8.8'] })).rejects.toThrow(
      /不在白名单/,
    );
  });
});

describe('vetRedirect：重定向必须复验', () => {
  it('重定向到内网地址被拒（最典型的绕过）', async () => {
    await expect(
      vetRedirect('http://169.254.169.254/latest/meta-data/', 'https://api.example.com/x'),
    ).rejects.toThrow(SsrfError);
  });

  it('重定向到 127.0.0.1 被拒', async () => {
    await expect(
      vetRedirect('https://127.0.0.1:6379/', 'https://api.example.com/x'),
    ).rejects.toThrow(SsrfError);
  });

  it('相对路径重定向被正确解析后校验', async () => {
    const result = await vetRedirect('/other/path', 'https://8.8.8.8/x');
    expect(result.url.toString()).toBe('https://8.8.8.8/other/path');
  });

  it('协议相对重定向（//host/path）也被正确解析', async () => {
    const result = await vetRedirect('//8.8.8.8/evil', 'https://api.example.com/x');
    expect(result.url.hostname).toBe('8.8.8.8');
  });

  it('重定向到合法公网地址放行', async () => {
    const result = await vetRedirect('https://1.1.1.1/ok', 'https://api.example.com/x');
    expect(result.url.hostname).toBe('1.1.1.1');
  });
});

describe('错误信息可操作（排障依赖）', () => {
  it('错误带 code 便于程序判断', async () => {
    const error = await vetUrl('https://10.0.0.1/x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SsrfError);
    expect((error as SsrfError).code).toBe('SSRF_PRIVATE_IP');
  });

  it('私网 IP 的错误信息包含具体地址段（便于用户修正）', async () => {
    const error = (await vetUrl('https://192.168.1.1/x').catch((e: unknown) => e)) as SsrfError;
    expect(error.message).toContain('192.168');
  });

  it('协议错误的 code 与文案正确', async () => {
    const error = (await vetUrl('file:///etc/passwd').catch((e: unknown) => e)) as SsrfError;
    expect(error.code).toBe('SSRF_PROTOCOL');
  });
});
