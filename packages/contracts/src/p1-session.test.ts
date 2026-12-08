import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P1-11 Web 会话链路的多处断层。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('P1-11: 401 拦截必须豁免认证端点', () => {
  const client = read('apps/web/src/lib/api-client.ts');

  it('有 AUTH_ENDPOINTS 清单，而不是只豁免 refresh', () => {
    /**
     * 早期只 `!path.startsWith('/auth/refresh')`。后果：
     *   登录输错密码 → 后端 401 → 误判为"会话过期" → 调 refreshSession()
     *   → 若浏览器还残留旧账号的 refresh cookie，**静默续期上一个账号**
     *     并重放登录请求 → 把"邮箱或密码不正确"覆盖成"登录状态已失效"
     */
    expect(client).toMatch(/const AUTH_ENDPOINTS = \[/);
    expect(client).toMatch(/'\/auth\/login'/);
    expect(client).toMatch(/'\/auth\/register'/);
    expect(client).toMatch(/AUTH_ENDPOINTS\.some\(/);
    expect(client).toMatch(/const allowRefresh = !AUTH_ENDPOINTS\.some\(/);
  });
});

describe('P1-11: Dashboard 也要处理 access 过期', () => {
  const layout = read('apps/web/src/app/(dashboard)/layout.tsx');

  it('用 getSessionWithReason 并渲染 SessionRefreshing', () => {
    /**
     * 早期只用 getMe()（失败一律 null）：
     * access 过期 → session=null → activeTenantId 丢失
     * → 客户端续期后请求不带 X-Tenant-Id
     * → 多租户用户从工作区 B **静默读写默认工作区 A**。
     * 没有报错、数据看起来正常，但作用在了错误的租户上。
     */
    expect(layout).toMatch(/getSessionWithReason/);
    expect(layout).toMatch(/reason === 'expired'/);
    expect(layout).toMatch(/SessionRefreshing/);
  });
});

describe('P1-11: 无效 cookie 不能把用户锁死', () => {
  const mw = read('apps/web/src/middleware.ts');
  const refreshing = read('apps/web/src/components/admin/session-refreshing.tsx');

  it('SessionRefreshing 失败时带 force=1 跳转', () => {
    /**
     * httpOnly cookie 浏览器 JS 删不掉：
     *   /login → middleware 见 orbit_at → 弹回 /dashboard
     *   → SSR 401 → 刷新失败 → 跳 /login → 又被弹回 … 死锁
     */
    expect(refreshing).toMatch(/force=1/);
  });

  it('middleware 识别 force 并清除三枚认证 cookie', () => {
    expect(mw).toMatch(/searchParams\.get\('force'\) === '1'/);
    const idx = mw.indexOf("searchParams.get('force') === '1'");
    const block = mw.slice(idx, idx + 600);
    expect(block).toMatch(/cookies\.delete\(name\)/);
    expect(block).toMatch(/ACCESS_COOKIE/);
    expect(block).toMatch(/REFRESH_COOKIE/);
    expect(block).toMatch(/SESSION_HINT_COOKIE/);
  });

  it('跳转保留完整路径（不写死 /admin）', () => {
    // 早期写死 /login?next=/admin：Dashboard 用户登回来被送到管理端
    expect(refreshing).toMatch(/window\.location\.pathname/);
    expect(refreshing).not.toMatch(/next=\/admin'/);
  });
});

describe('P1-11: /playground 必须在保护范围内', () => {
  const mw = read('apps/web/src/middleware.ts');

  it('PROTECTED_PREFIXES 与 matcher 都包含 playground', () => {
    /**
     * 早期完全漏配：未登录可以直接访问 /playground
     * （matcher 不含它 → middleware 根本不执行）。
     */
    expect(mw).toMatch(/'\/playground',\s*\n/);
    expect(mw).toMatch(/'\/playground\/:path\*'/);
  });
});

describe('P1-11: 非 JSON 请求也通过同一入口续期', () => {
  it('流式问答、文件上传和 CSV 导出都使用 fetchWithSession', () => {
    for (const file of ['sse.ts', 'knowledge-api.ts', 'audit-api.ts']) {
      const source = read(`apps/web/src/lib/${file}`);
      expect(source, file).toMatch(/await fetchWithSession\(/);
      expect(source, file).not.toMatch(/await fetch\(/);
    }
  });
});
