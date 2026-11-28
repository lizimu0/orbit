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
      window.location.href = '/login?next=/admin';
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
