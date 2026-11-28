'use client';

import { useEffect, useState } from 'react';

/**
 * 访问令牌过期时的过渡界面。
 *
 * ── 为什么需要它 ──
 *
 * 服务端组件（layout）无法设置 cookie，也不能调用浏览器端的刷新逻辑。
 * 当 access token 过期但 refresh token 仍有效时：
 *   - 服务端 `getMe()` 拿到 401 → 无法判断身份
 *   - 如果直接 redirect('/login')，用户会被无谓地要求重新登录
 *
 * 这个组件在**客户端**跑，调用 api-client 的刷新逻辑
 * （它会用 httpOnly 的 refresh cookie 换新 token 并保存），
 * 成功后 `router.refresh()` 重新渲染服务端部分，用户无感。
 *
 * 失败才跳登录页。
 *
 * ── 为什么失败时要清 orbit_at（P1-11）──
 *
 *   middleware 用「有没有 orbit_at」判断已登录，并把访问 /login 的人弹回 /dashboard。
 *   如果 orbit_at 存在但**永久无效**（token 被撤销、密钥轮换、refresh 也失效），
 *   就会出现死锁：
 *     访问 /login → middleware 见 orbit_at → 弹回 /dashboard
 *     → SSR 401 → SessionRefreshing → 刷新失败 → 跳 /login → 又被弹回 …
 *
 *   浏览器端 JS **无法删除 httpOnly cookie**，所以这里退一步：
 *   失败时不直接跳 /login，而是先跳一个**带标记的地址**，
 *   由 middleware 在识别到 `?force=1` 时主动清掉无效 cookie 再放行。
 */
export function SessionRefreshing() {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        // refreshSession 内部会在成功时保存新 token（见 api-client 的实现）
        const { refreshSession } = await import('@/lib/api-client');
        const ok = await refreshSession();
        if (cancelled) return;

        if (ok) {
          // 刷新成功后重新加载：服务端 layout 这次能拿到身份
          window.location.reload();
          return;
        }
        setFailed(true);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // 延迟跳转：给用户一个短暂提示，而不是瞬间闪走
  useEffect(() => {
    if (!failed) return;
    const timer = setTimeout(() => {
      /**
       * ⚠️ 必须带上**当前完整路径**（P1-11）。
       *
       *   早期写死 `/login?next=/admin`：
       *     - Dashboard 用户续期失败后登回来会被送到管理端（不是他原来的页面）
       *     - 任何子路径都丢失（在 /knowledge/xxx 上失败，重登后回到 /admin 根）
       *
       *   用 location.pathname + search 保留原位置；
       *   如果失败发生在 /login 或 /admin 本身，回落逻辑也能正常工作。
       */
      const current = `${window.location.pathname}${window.location.search}`;
      const next =
        current.startsWith('/login') || current.startsWith('/register') ? '/dashboard' : current;
      // force=1 让 middleware 清掉无效的 orbit_at —— 否则会陷入
      // 「/login 被弹回 /dashboard → 401 → 跳 /login → 又被弹回」的死锁
      window.location.href = `/login?force=1&next=${encodeURIComponent(next)}`;
    }, 1200);
    return () => clearTimeout(timer);
  }, [failed]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface">
      <div className="text-center">
        <div className="mx-auto mb-3 size-5 animate-spin rounded-full border-2 border-muted border-t-primary" />
        <p className="text-sm text-muted-foreground">
          {failed ? '登录已失效，正在跳转到登录页…' : '正在恢复会话…'}
        </p>
      </div>
    </div>
  );
}
