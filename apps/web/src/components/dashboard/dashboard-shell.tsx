'use client';

import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Spinner,
  useToast,
} from '@orbit/ui';
import {
  ArrowUpRight,
  BookOpen,
  Building2,
  ChevronsUpDown,
  LogOut,
  Menu,
  MessageSquare,
  UserRound,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Logo } from '@/components/logo';
import { bindTenantScope } from '@/lib/api-client';
import type { ApiUser, DashboardSession } from '@/lib/api-types';
import { SITE } from '@/lib/env';
import { useLogout } from '@/lib/hooks/use-auth';
import { NAV_ITEMS } from '@/lib/nav';
import { useUiStore } from '@/lib/stores/ui-store';
import { saveWorkspace } from '@/lib/workspace';
import { SidebarNav } from './sidebar-nav';

export interface DashboardShellProps {
  session: DashboardSession | null;
  children: ReactNode;
}

function useCurrentNav(): { label: string; href: string } {
  const pathname = usePathname();
  const match = NAV_ITEMS.find(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );
  if (match) return { label: match.label, href: match.href };
  // /docs 不在主导航里，但面包屑仍应给出准确位置而不是笼统的「控制台」
  if (pathname === '/docs' || pathname.startsWith('/docs/')) {
    return { label: '开发文档', href: '/docs' };
  }
  return { label: '控制台', href: '/dashboard' };
}

function TenantSwitcher({ session }: { session: DashboardSession | null }) {
  const tenants = session?.tenants ?? [];
  const current = tenants.find((tenant) => tenant.id === session?.activeTenantId);

  function selectTenant(tenantId: string) {
    if (!session || tenantId === session.activeTenantId) return;
    saveWorkspace(session.user.id, tenantId);
    // 重新加载文档以隔离旧工作区的缓存、表单和仍在运行的请求。
    if (window.location.search || window.location.hash) {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
    window.location.reload();
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="切换工作区"
          className="flex w-full items-center justify-between gap-2 rounded-xl border border-border bg-card px-2.5 py-2 text-left shadow-[0_1px_2px_rgba(25,24,21,0.03)] transition-colors hover:border-border-strong hover:bg-card/90"
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-surface text-muted-foreground ring-1 ring-border/70">
              <Building2 className="size-3.5" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block truncate text-xs font-medium text-foreground">
                {current?.name ?? '选择工作区'}
              </span>
              {current?.planTier ? (
                <span className="block font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
                  {current.planTier}
                </span>
              ) : null}
            </span>
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel>切换工作区</DropdownMenuLabel>
        {tenants.length > 0 ? (
          tenants.map((tenant) => (
            <DropdownMenuItem key={tenant.id} onSelect={() => selectTenant(tenant.id)}>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="truncate">{tenant.name}</span>
                {tenant.id === current?.id ? (
                  <Badge variant="default" className="ml-auto">
                    当前
                  </Badge>
                ) : null}
              </span>
            </DropdownMenuItem>
          ))
        ) : (
          <div className="px-2.5 py-2 text-xs text-muted-foreground">
            {session ? '暂无工作区' : '暂无法读取工作区'}
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SidebarUserMenu({ user, compact = false }: { user: ApiUser | null; compact?: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const logout = useLogout();

  function handleLogout() {
    logout.mutate(undefined, {
      onSuccess: () => {
        router.replace('/login');
        router.refresh();
      },
      onError: (error) => {
        toast.toast({ variant: 'error', title: '退出失败', description: error.message });
      },
    });
  }

  const displayName = user?.name ?? user?.email ?? 'Orbit 用户';
  const initial = displayName.slice(0, 1).toUpperCase();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {compact ? (
          <Button variant="ghost" size="icon-sm" aria-label="用户菜单" className="rounded-lg">
            <span className="grid size-7 place-items-center rounded-lg bg-ink text-xs font-medium text-primary-foreground">
              {initial}
            </span>
          </Button>
        ) : (
          <button
            type="button"
            className="flex w-full items-center gap-2.5 rounded-xl border border-transparent px-2.5 py-2 text-left transition-colors hover:border-border hover:bg-card"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-ink text-xs font-medium text-primary-foreground">
              {initial}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium text-foreground">
                {displayName}
              </span>
              <span className="block truncate text-[11px] text-muted-foreground">
                {user?.email ?? '会话信息未连接'}
              </span>
            </span>
            <ChevronsUpDown
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="text-foreground">
          <span className="block truncate text-sm font-medium">{displayName}</span>
          {user?.email ? (
            <span className="mt-0.5 block truncate text-xs font-normal text-muted-foreground">
              {user.email}
            </span>
          ) : null}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings">
            <UserRound className="size-4" aria-hidden="true" />
            账号与成员设置
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive onSelect={handleLogout} disabled={logout.isPending}>
          <LogOut className="size-4" aria-hidden="true" />
          {logout.isPending ? '退出中…' : '退出登录'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function DashboardShell({ session, children }: DashboardShellProps) {
  const pathname = usePathname();
  const [scopeReady, setScopeReady] = useState(false);
  const sidebarOpen = useUiStore((state) => state.sidebarOpen);
  const setSidebarOpen = useUiStore((state) => state.setSidebarOpen);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const current = useCurrentNav();
  const user = session?.user ?? null;
  const activeTenantId = session?.activeTenantId ?? null;

  useEffect(() => {
    const releaseScope = bindTenantScope(activeTenantId);
    setScopeReady(true);
    return releaseScope;
  }, [activeTenantId]);

  useEffect(() => {
    setSidebarOpen(false);
  }, [pathname, setSidebarOpen]);

  return (
    <div className="flex min-h-dvh bg-background text-foreground">
      {/* 桌面端固定亚麻侧边栏 */}
      <aside className="sticky top-0 hidden h-dvh w-[244px] shrink-0 flex-col border-r border-border bg-surface lg:flex">
        <div className="flex h-14 items-center px-5">
          <Link href="/dashboard" className="inline-flex items-center" aria-label="Orbit 控制台">
            <Logo size="sm" />
          </Link>
        </div>

        <div className="px-3 pb-4">
          <TenantSwitcher session={session} />
        </div>

        <div className="soft-scrollbar flex-1 overflow-y-auto pb-4">
          <SidebarNav />
        </div>

        <div className="border-t border-border p-3 space-y-1.5">
          {/*
            ⚠️ 站内路径不能带 `target="_blank"`。

            `docsUrl` 从假外链（`https://orbit.dev/docs`）改成站内 `/docs` 后，
            这行的 `target="_blank"` 会**新开一个标签页** ——
            当前页看起来毫无变化，用户会以为点了没反应。

            E2E 实测就是这么发现的：点击后 URL 仍是 /dashboard。
          */}
          <Link
            href={SITE.docsUrl}
            prefetch={false}
            className="flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            <span className="inline-flex items-center gap-2">
              <BookOpen className="size-3.5" aria-hidden="true" />
              开发文档
            </span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </Link>
          <SidebarUserMenu user={user} />
        </div>
      </aside>

      {/* 移动端抽屉侧边栏 */}
      {sidebarOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button
            type="button"
            aria-label="关闭侧边栏"
            className="absolute inset-0 bg-ink/35 backdrop-blur-[2px]"
            onClick={() => setSidebarOpen(false)}
          />
          <div className="mobile-nav-panel relative flex h-full w-[272px] flex-col border-r border-border bg-surface shadow-2xl">
            <div className="flex h-14 items-center justify-between px-4">
              <Logo size="sm" />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="关闭侧边栏"
                onClick={toggleSidebar}
              >
                <X aria-hidden="true" />
              </Button>
            </div>
            <div className="px-3 pb-3">
              <TenantSwitcher session={session} />
            </div>
            <div className="soft-scrollbar flex-1 overflow-y-auto pb-4">
              <SidebarNav onNavigate={() => setSidebarOpen(false)} />
            </div>
            <div className="border-t border-border p-3">
              <SidebarUserMenu user={user} />
            </div>
          </div>
        </div>
      ) : null}

      {/* 主区域 */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-border/80 bg-background/85 px-4 backdrop-blur-md sm:px-8 lg:px-10">
          <Button
            variant="ghost"
            size="icon-sm"
            className="lg:hidden"
            aria-label="打开侧边栏"
            onClick={toggleSidebar}
          >
            <Menu aria-hidden="true" />
          </Button>

          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span className="hidden sm:inline">Orbit</span>
            <span className="hidden text-border-strong sm:inline">/</span>
            <span className="truncate font-medium text-foreground">{current.label}</span>
          </div>

          <div className="ml-auto flex items-center gap-2">
            {current.href !== '/playground' ? (
              <Button variant="outline" size="sm" asChild>
                <Link href="/playground">
                  <MessageSquare className="size-3.5 text-accent" aria-hidden="true" />
                  对话调试
                </Link>
              </Button>
            ) : null}
            <div className="lg:hidden">
              <SidebarUserMenu user={user} compact />
            </div>
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-8 sm:py-8 lg:px-10">
          <div className="mx-auto w-full max-w-[1220px]">
            {scopeReady ? children : <Spinner label="加载工作区" />}
          </div>
        </main>
      </div>
    </div>
  );
}
