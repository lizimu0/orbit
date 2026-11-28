import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P2 第三批：seed 生产护栏 + 既已正确的防护项（回归锁定）。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');

describe('P2: seed 必须拒绝在生产环境执行', () => {
  const seed = read('packages/db/src/seed.ts');
  const code = stripComments(seed);

  it('main() 开头检查 NODE_ENV=production', () => {
    /**
     * seed 会创建密码已知（orbit-demo-2026）的 OWNER 账号。
     * 在生产误跑一次，就等于在公网留下一个"密码写在文档里"的入口，
     * 而它看起来完全像一个正常租户。
     *
     * 常见触发：部署脚本不区分环境 / 新同事按 README 在线上执行 / CI 复用本地 .env。
     */
    expect(code).toMatch(/process\.env\.NODE_ENV === 'production'/);
    expect(code).toMatch(/process\.env\.ALLOW_SEED_IN_PRODUCTION !== 'yes'/);
    expect(code).toMatch(/process\.exit\(1\)/);
  });

  it('拒绝信息说明了风险与放行方式', () => {
    expect(seed).toMatch(/密码已知/);
    expect(seed).toMatch(/ALLOW_SEED_IN_PRODUCTION=yes/);
  });
});

describe('回归锁定：表达式引擎的原型逃逸防护', () => {
  const expr = read('apps/worker/src/processors/expression.ts');

  it('禁止 constructor / __proto__ / prototype', () => {
    /**
     * 图定义来自用户输入，`x.constructor.prototype` 这类表达式
     * 能拿到 Function 构造器 → 完全逃逸沙箱。
     */
    expect(expr).toMatch(/key === '__proto__'/);
    expect(expr).toMatch(/key === 'constructor'/);
    expect(expr).toMatch(/'prototype'/);
  });

  it('不支持算术运算时明确报错，不静默返回 false', () => {
    // 语法刻意极小（无 + - * /），遇到就抛错
    const head = expr.slice(0, 2000);
    expect(head).toMatch(/不支持（明确报错，而不是静默返回 false）/);
  });
});

describe('回归锁定：CSRF 防护依赖 SameSite', () => {
  const cookies = read('apps/api/src/lib/cookies.ts');

  it('认证 cookie 是 SameSite=lax', () => {
    /**
     * 项目没有单独的 CSRF token，防护靠 SameSite：
     * `lax` 会阻止跨站 POST/PUT/DELETE 携带 cookie。
     *
     * 如果有人把它改成 `none`（为了让跨域嵌入生效），
     * CSRF 防护会**整体失效**，而这个改动看起来只是"放宽一点"。
     */
    expect(cookies).toMatch(/sameSite: 'lax'/);
    expect(cookies).toMatch(/httpOnly: true/);
  });
});

describe('回归锁定：5xx 不泄漏内部信息', () => {
  const handler = read('apps/api/src/plugins/error-handler.ts');

  it('兜底 500 返回固定文案', () => {
    /**
     * 直接返回 error.message 会把内网地址、SQL 片段、
     * Prisma 的错误细节暴露给调用方。
     */
    const code = stripComments(handler);
    expect(code).toMatch(/INTERNAL_ERROR', '服务器内部错误，请稍后重试'/);
  });

  it('数据库不可达归一化为 503 且不含连接信息', () => {
    expect(handler).toMatch(/isDatabaseUnavailable/);
    expect(handler).toMatch(/SERVICE_UNAVAILABLE', '服务暂时不可用，请稍后重试'/);
  });
});

describe('回归锁定：rollup 用 UTC 且幂等', () => {
  const rollup = read('apps/worker/src/processors/usage-rollup.ts');

  it('按 UTC 日切分', () => {
    // 用本地时区会让跨时区的租户在不同日子被统计，对账对不上
    expect(rollup).toMatch(/setUTCHours\(0, 0, 0, 0\)/);
    expect(rollup).toMatch(/AT TIME ZONE 'UTC'/);
  });

  it('有 advisory lock 与幂等 ON CONFLICT', () => {
    expect(rollup).toMatch(/pg_advisory_xact_lock/);
    // ON CONFLICT 与 DO UPDATE 之间隔着整行，不能用单行贪婪匹配
    expect(rollup).toMatch(/ON CONFLICT \(/);
    expect(rollup).toMatch(/DO UPDATE SET/);
  });
});
