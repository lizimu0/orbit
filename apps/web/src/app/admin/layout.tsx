import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { AdminNav } from '@/components/admin/admin-nav';
import { SessionRefreshing } from '@/components/admin/session-refreshing';
import { getSessionWithReason } from '@/lib/session-reason';

export const metadata: Metadata = {
  title: {
    default: '平台管理',
    template: '%s · 平台管理 · Orbit',
  },
};

/**
 * 管理端布局。
 *
 * ── 为什么独立于 (dashboard) ──
 *
 * 租户控制台的布局依赖「当前工作区」（DashboardShell 需要 activeTenantId）。
 * 而平台管理是**跨租户**的，没有也不该有"当前租户"的概念。
 * 塞进同一个布局会导致：
 *   - 侧边栏显示租户切换器（但管理端不关心租户）
 *   - 进入页面时强制要求选中工作区
 *
 * ── 权限校验的位置 ──
 *
 * 这里做**服务端**校验（getMe 后检查 isPlatformAdmin）。
 * 这是纯 UX 考虑（未授权用户不该看到页面骨架），
 * **不是安全边界** —— 真正的边界是后端每个接口的 requirePlatformAdmin。
 * 前端校验可以被绕过，后端不能。
 */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const { session, reason } = await getSessionWithReason();

  /**
   * ⚠️ **区分「未登录」与「只是 access token 过期」。**
   *
   * 早期一律 `redirect('/login')` —— 但 getMe 把三种情况都压成 null：
   *   1. 真没登录
   *   2. access 过期（refresh 还有效，本可静默续期）
   *   3. 后端不可达
   *
   * 第 2 种被当成第 1 种处理，用户明明还能续期却被要求重新登录。
   * 现在：只有 `unauthorized` 才跳登录；`expired` 交给客户端去换 token。
   */
  if (!session && reason === 'expired') {
    return <SessionRefreshing />;
  }

  if (!session) {
    redirect('/login?next=/admin');
  }

  if (!session.user.isPlatformAdmin) {
    // 不是管理员：跳回控制台而不是显示 403 页面 ——
    // 不让人知道"这里存在一个管理端"。
    redirect('/dashboard');
  }

  return (
    <div className="min-h-screen bg-surface">
      <header className="border-b border-border bg-background">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-4">
          <div className="flex items-center gap-3">
            <Link href="/admin" className="text-sm font-semibold">
              Orbit 平台管理
            </Link>
            <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive">
              运维专用
            </span>
          </div>
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span>{session.user.email}</span>
            <Link href="/dashboard" className="hover:text-foreground">
              返回控制台
            </Link>
          </div>
        </div>
      </header>

      <div className="mx-auto flex max-w-7xl gap-6 px-4 py-6">
        <aside className="w-48 shrink-0">
          <AdminNav />
        </aside>
        <main className="min-w-0 flex-1">{children}</main>
      </div>
    </div>
  );
}
