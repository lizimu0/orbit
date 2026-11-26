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
  useToast,
} from '@orbit/ui';
import { Building2, ChevronDown, LogOut, Menu, UserRound, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import type { ReactNode } from 'react';
import { useEffect } from 'react';
import { Logo } from '@/components/logo';
import type { ApiUser } from '@/lib/api-types';
import { useLogout } from '@/lib/hooks/use-auth';
import { useTenants } from '@/lib/hooks/use-tenants';
import { NAV_ITEMS } from '@/lib/nav';
import { useUiStore } from '@/lib/stores/ui-store';
import { SidebarNav } from './sidebar-nav';

export interface DashboardShellProps {
  user: ApiUser | null;
  children: ReactNode;
}

/** 当前页标题：取路径匹配的导航项，找不到就用「控制台」 */
function useCurrentTitle(): string {
  const pathname = usePathname();
  const match = NAV_ITEMS.find(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );
  return match?.label ?? '控制台';
}

function TenantSwitcher() {
  const { data, isError, isLoading } = useTenants();
  const activeTenantId = useUiStore((state) => state.activeTenantId);
  const setActiveTenantId = useUiStore((state) => state.setActiveTenantId);
  const tenants = data ?? [];
  const current = tenants.find((tenant) => tenant.id === activeTenantId) ?? tenants[0];

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="max-w-56 justify-between">
          <span className="flex min-w-0 items-center gap-2">
            <Building2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">
              {current?.name ?? (isLoading ? '加载中…' : '我的团队')}
            </span>
          </span>
          <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>切换团队</DropdownMenuLabel>
        {tenants.length > 0 ? (
          tenants.map((tenant) => (
            <DropdownMenuItem key={tenant.id} onSelect={() => setActiveTenantId(tenant.id)}>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="truncate">{tenant.name}</span>
                {tenant.id === current?.id ? (
                  <Badge variant="secondary" className="ml-auto">
                    当前
                  </Badge>
                ) : null}
              </span>
            </DropdownMenuItem>
          ))
        ) : (
          <div className="px-2 py-1.5 text-xs text-muted-foreground">
            {isError ? '团队列表加载失败（后端未启动？）' : '暂无团队'}
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function UserMenu({ user }: { user: ApiUser | null }) {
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
        toast.toast({
          variant: 'error',
          title: '退出失败',
          description: error.message,
        });
      },
    });
  }

  const displayName = user?.name ?? user?.email ?? '未登录用户';

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="用户菜单">
          <span className="grid size-7 place-items-center rounded-full bg-brand-100 text-xs font-semibold text-brand-700">
            {displayName.slice(0, 1).toUpperCase()}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="text-foreground">
          <span className="block truncate text-sm font-medium">{displayName}</span>
          {user?.email ? (
            <span className="block truncate text-xs font-normal text-muted-foreground">
              {user.email}
            </span>
          ) : null}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings">
            <UserRound aria-hidden="true" />
            账号设置
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive onSelect={handleLogout} disabled={logout.isPending}>
          <LogOut aria-hidden="true" />
          {logout.isPending ? '退出中…' : '退出登录'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * 控制台外壳：桌面端固定侧栏，移动端抽屉。
 * 抽屉状态放 zustand，避免在布局层反复透传 props。
 */
export function DashboardShell({ user, children }: DashboardShellProps) {
  const pathname = usePathname();
  const sidebarOpen = useUiStore((state) => state.sidebarOpen);
  const setSidebarOpen = useUiStore((state) => state.setSidebarOpen);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const title = useCurrentTitle();

  // 路由变化时自动收起移动端抽屉
  useEffect(() => {
    setSidebarOpen(false);
  }, [pathname, setSidebarOpen]);

  return (
    <div className="flex min-h-dvh bg-surface">
      {/* 桌面侧栏 */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-border bg-background lg:flex">
        <div className="flex h-14 items-center px-4">
          <Link href="/dashboard" className="inline-flex items-center" aria-label="Orbit 控制台">
            <Logo />
          </Link>
        </div>
        <div className="flex-1 overflow-y-auto py-2">
          <SidebarNav />
        </div>
        <div className="border-t border-border p-3 text-[11px] text-muted-foreground">
          {user ? `已登录：${user.email}` : '会话信息不可用'}
        </div>
      </aside>

      {/* 移动端抽屉 */}
      {sidebarOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button
            type="button"
            aria-label="关闭侧边栏"
            className="absolute inset-0 bg-slate-950/40"
            onClick={() => setSidebarOpen(false)}
          />
          <div className="relative flex h-full w-64 flex-col border-r border-border bg-background">
            <div className="flex h-14 items-center justify-between px-4">
              <Logo />
              <Button variant="ghost" size="icon" aria-label="关闭侧边栏" onClick={toggleSidebar}>
                <X aria-hidden="true" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto py-2">
              <SidebarNav onNavigate={() => setSidebarOpen(false)} />
            </div>
          </div>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-border bg-background/90 px-4 backdrop-blur sm:px-6">
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            aria-label="打开侧边栏"
            onClick={toggleSidebar}
          >
            <Menu aria-hidden="true" />
          </Button>
          <h1 className="truncate text-sm font-semibold">{title}</h1>
          <div className="ml-auto flex items-center gap-2">
            <TenantSwitcher />
            <UserMenu user={user} />
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8">
          <div className="mx-auto w-full max-w-6xl">{children}</div>
        </main>
      </div>
    </div>
  );
}
