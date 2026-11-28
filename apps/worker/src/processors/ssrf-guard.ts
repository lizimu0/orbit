import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * SSRF 防护。
 *
 * 威胁模型：Agent 的 HTTP 工具由租户配置 URL，模型可以决定最终请求目标。
 * 如果不校验，攻击者可以让模型访问：
 *   - 云元数据服务（169.254.169.254）→ 拿到实例凭证 → 接管账号
 *   - 内网服务（10.x / 192.168.x）→ 绕过边界访问内部系统
 *   - localhost（127.0.0.1:6379）→ 访问本机 Redis 等
 *
 * 防护分三层，缺一不可：
 *
 * 1. **协议白名单**：只允许 https（开发可 http 但仅限 localhost）。
 *
 * 2. **DNS 解析后校验 IP**（关键）：
 *    只校验主机名没用——攻击者可以用 `evil.com` 解析到 127.0.0.1。
 *    必须先解析，再检查解析结果是否落在私网段。
 *    这就是 DNS rebinding 攻击的防线。
 *
 * 3. **禁止重定向**：
 *    即使初始 URL 合法，服务端可以 302 到 http://169.254.169.254/。
 *    所以必须 redirect: 'manual'，看到 3xx 就当失败，而不是跟随。
 *
 * ⚠️ 已知残留风险（诚实记录）：
 *    - DNS 在「解析」与「实际连接」之间可能被再次污染（TOCTOU）。
 *      彻底解决需要「解析出的 IP 直接用于连接」（自建 agent），
 *      当前用 fetch 无法控制，属于 Node HTTP 栈的限制。
 *    - 缓解：解析结果与连接间隔极短（毫秒级），且短 TTL 的 rebinding
 *      需要攻击者控制 DNS 且精确计时，实际利用难度高。
 */

export class SsrfError extends Error {
  readonly code: string;
  constructor(message: string, code = 'SSRF_BLOCKED') {
    super(message);
    this.name = 'SsrfError';
    this.code = code;
  }
}

export interface UrlGuardOptions {
  /** 是否允许 http（仅用于本地开发） */
  allowHttp?: boolean;
  /** 允许的主机白名单；为空时按「公网 + 非私有」策略放行 */
  allowedHosts?: string[];
  /** 允许访问私网地址（默认 false，仅在明确需要时开启） */
  allowPrivateNetwork?: boolean;
}

/** 私有/保留地址段（IPv4 CIDR） */
const BLOCKED_IPV4_CIDRS: Array<{ base: number; mask: number; label: string }> = [
  { base: ipv4ToInt('0.0.0.0'), mask: 8, label: '0.0.0.0/8' }, // 本网络
  { base: ipv4ToInt('10.0.0.0'), mask: 8, label: '10.0.0.0/8' }, // 私网
  { base: ipv4ToInt('100.64.0.0'), mask: 10, label: '100.64.0.0/10' }, // CGNAT
  { base: ipv4ToInt('127.0.0.0'), mask: 8, label: '127.0.0.0/8' }, // 回环
  { base: ipv4ToInt('169.254.0.0'), mask: 16, label: '169.254.0.0/16' }, // 链路本地（含云元数据）
  { base: ipv4ToInt('172.16.0.0'), mask: 12, label: '172.16.0.0/12' }, // 私网
  { base: ipv4ToInt('192.0.0.0'), mask: 24, label: '192.0.0.0/24' },
  { base: ipv4ToInt('192.168.0.0'), mask: 16, label: '192.168.0.0/16' }, // 私网
  { base: ipv4ToInt('192.0.2.0'), mask: 24, label: '192.0.2.0/24' }, // 文档用
  { base: ipv4ToInt('198.18.0.0'), mask: 15, label: '198.18.0.0/15' }, // 基准测试
  { base: ipv4ToInt('198.51.100.0'), mask: 24, label: '198.51.100.0/24' },
  { base: ipv4ToInt('203.0.113.0'), mask: 24, label: '203.0.113.0/24' },
  { base: ipv4ToInt('224.0.0.0'), mask: 4, label: '224.0.0.0/4' }, // 组播
  { base: ipv4ToInt('240.0.0.0'), mask: 4, label: '240.0.0.0/4' }, // 保留
];

/**
 * IPv4 转 32 位无符号整数。
 *
 * ⚠️ 必须用 `>>> 0` 转无符号：JS 的 `<<` 是有符号 32 位运算，
 *    `192.168.1.1` 的 `(192 << 24)` 会溢出成负数，
 *    导致与 mask 比较时永远不等（这正是初版的 bug：
 *    192.168 段与 224 段全部漏检）。
 */
function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return -1;
  }
  const a = parts[0] as number;
  const b = parts[1] as number;
  const c = parts[2] as number;
  const d = parts[3] as number;
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function isBlockedIpv4(ip: string): string | null {
  const value = ipv4ToInt(ip);
  if (value < 0) return null;

  for (const cidr of BLOCKED_IPV4_CIDRS) {
    const maskBits = (0xffffffff << (32 - cidr.mask)) >>> 0;
    if ((value & maskBits) >>> 0 === (cidr.base & maskBits) >>> 0) {
      return cidr.label;
    }
  }
  return null;
}

/**
 * IPv6 检查。
 *
 * 关注几类：
 *   - ::1（回环）
 *   - ::（未指定）
 *   - fc00::/7（唯一本地地址，相当于 IPv4 私网）
 *   - fe80::/10（链路本地）
 *   - ::ffff:a.b.c.d（IPv4 映射，必须拆出来按 IPv4 判）
 */
function isBlockedIpv6(ip: string): string | null {
  const address = ip.split('%')[0];
  const normalized = new URL(`https://[${address}]/`).hostname.slice(1, -1);

  if (normalized === '::1' || normalized === '::') return 'IPv6 回环/未指定';

  // IPv4-mapped：::ffff:127.0.0.1
  const mapped = /^::ffff:([a-f\d]+):([a-f\d]+)$/.exec(normalized);
  if (mapped?.[1] && mapped[2]) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    const ipv4 = [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
    const blocked = isBlockedIpv4(ipv4);
    if (blocked) return `IPv4-mapped ${blocked}`;
    return null;
  }

  // fc00::/7（fc 与 fd 开头）
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return 'IPv6 唯一本地地址 (fc00::/7)';
  // fe80::/10
  if (/^fe[89ab][0-9a-f]:/.test(normalized)) return 'IPv6 链路本地 (fe80::/10)';

  /**
   * 特殊用途的 2001::/32 段（含 Teredo）必须拦截。
   *
   * ⚠️ Teredo 地址的**压缩形式**是 `2001:0:...`（注意 `0` 不是 `:`）。
   *
   *   早期正则只写 `^2001:(?:db8:|:)`，漏掉了压缩后中间的 `0`：
   *     2001:0:4136:e378:8000:63bf:3fff:fdd2  →  实测被放行
   *   而 Teredo 地址的后 32 位是**混淆过的 IPv4**，
   *   攻击者可借此指向 169.254.169.254 或内网地址。
   *
   * 拦截范围：
   *   - `2001:0:`  → Teredo（2001::/32）
   *   - `2001:db8:` → 文档示例段
   *   - `2001:2:` / `2001:10:` / `2001:20:` → 基准测试 / ORCHID
   *   - `2001::`    → 直接写成双冒号的形式
   */
  if (/^2002:/.test(normalized)) return 'IPv6 6to4 地址 (2002::/16)';
  if (/^2001:(?:0|2|10|20|db8|:)/.test(normalized)) {
    return 'IPv6 特殊用途段 (2001::/32 等，含 Teredo)';
  }

  if (!/^[23][a-f\d]{3}:/.test(normalized)) {
    return 'IPv6 非公网地址';
  }

  return null;
}

/** 判断某个 IP 是否被禁止（供测试与日志使用） */
export function checkIpBlocked(ip: string): string | null {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return `无法识别的 IP：${ip}`;
}

export interface VettedUrl {
  url: URL;
  /** 解析出的 IP（用于日志审计） */
  resolvedIps: string[];
}

/**
 * 校验并解析目标 URL。
 *
 * 必须**在真正发请求前**调用。返回的 resolvedIps 应记入日志：
 * 事后审计「这个工具访问了哪些 IP」是排查泄露的关键线索。
 */
export async function vetUrl(rawUrl: string, options: UrlGuardOptions = {}): Promise<VettedUrl> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError(`URL 格式非法：${rawUrl}`, 'SSRF_INVALID_URL');
  }

  // --- 协议白名单 ---
  const isLocalHost =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '::1' ||
    url.hostname === '[::1]';

  if (url.protocol === 'http:') {
    // http 只允许在「明确开启」或「本地地址」时使用
    if (!options.allowHttp && !isLocalHost) {
      throw new SsrfError('仅允许 https（http 仅限本地开发）', 'SSRF_PROTOCOL');
    }
  } else if (url.protocol !== 'https:') {
    throw new SsrfError(`不支持的协议：${url.protocol}`, 'SSRF_PROTOCOL');
  }

  // --- 主机白名单（若配置了，则只允许列表内） ---
  if (options.allowedHosts && options.allowedHosts.length > 0) {
    const host = url.hostname.toLowerCase();
    const matched = options.allowedHosts.some(
      (allowed) => host === allowed.toLowerCase() || host.endsWith(`.${allowed.toLowerCase()}`),
    );
    if (!matched) {
      throw new SsrfError(
        `主机不在白名单内：${host}（允许：${options.allowedHosts.join(', ')}）`,
        'SSRF_HOST_NOT_ALLOWED',
      );
    }
  }

  // --- 字面量 IP 直接检查（不解析） ---
  const literalFamily = isIP(url.hostname.replace(/^\[|\]$/g, ''));
  if (literalFamily !== 0) {
    const ip = url.hostname.replace(/^\[|\]$/g, '');
    const blocked = checkIpBlocked(ip);
    if (blocked && !options.allowPrivateNetwork) {
      throw new SsrfError(`目标 IP 被禁止：${ip}（${blocked}）`, 'SSRF_PRIVATE_IP');
    }
    return { url, resolvedIps: [ip] };
  }

  // --- DNS 解析后检查（防 DNS rebinding） ---
  let addresses: Array<{ address: string; family: number }>;
  try {
    const result = await lookup(url.hostname, { all: true, verbatim: true });
    addresses = result;
  } catch (error) {
    throw new SsrfError(
      `无法解析主机名：${url.hostname}（${error instanceof Error ? error.message : String(error)}）`,
      'SSRF_DNS_FAILED',
    );
  }

  if (addresses.length === 0) {
    throw new SsrfError(`主机名无解析结果：${url.hostname}`, 'SSRF_DNS_EMPTY');
  }

  const resolvedIps: string[] = [];
  for (const entry of addresses) {
    const blocked = checkIpBlocked(entry.address);
    if (blocked && !options.allowPrivateNetwork) {
      // 关键：任一解析结果落在私网就拒绝，不能「有一个公网就行」——
      // 攻击者可以让 DNS 同时返回公网与私网地址，然后选择连接私网那个。
      throw new SsrfError(
        `主机 ${url.hostname} 解析到被禁止的地址 ${entry.address}（${blocked}）`,
        'SSRF_PRIVATE_IP',
      );
    }
    resolvedIps.push(entry.address);
  }

  return { url, resolvedIps };
}

/**
 * 检查重定向目标是否安全。
 *
 * 为什么必须显式检查：
 *   fetch 默认跟随重定向。即使初始 URL 通过校验，
 *   服务端 302 到 http://169.254.169.254/ 就能绕过全部防护。
 *   所以调用方必须用 redirect: 'manual'，然后把 Location 交给这个函数复验。
 */
export async function vetRedirect(
  location: string,
  baseUrl: string,
  options: UrlGuardOptions = {},
): Promise<VettedUrl> {
  let absolute: string;
  try {
    absolute = new URL(location, baseUrl).toString();
  } catch {
    throw new SsrfError(`重定向目标非法：${location}`, 'SSRF_INVALID_REDIRECT');
  }
  return vetUrl(absolute, options);
}
