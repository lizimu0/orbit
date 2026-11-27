'use client';

import { cn } from '@orbit/ui';
import { Building2, CreditCard, LayoutDashboard, ScrollText, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

/**
 * 管理端侧边导航。
 *
 * 只有 5 个入口 —— 管理端的价值在「快速定位问题租户」，
 * 不是功能多。多一个入口就多一份需要维护的界面。
 */
const ITEMS = [
  { href: '/admin', label: '平台概览', icon: LayoutDashboard, exact: true },
  { href: '/admin/tenants', label: '租户', icon: Building2, exact: false },
  { href: '/admin/users', label: '用户', icon: Users, exact: false },
  { href: '/admin/plans', label: '套餐', icon: CreditCard, exact: false },
  { href: '/admin/audit', label: '平台审计', icon: ScrollText, exact: false },
] as const;

export function AdminNav() {
  const pathname = usePathname();

  return (
    <nav className="space-y-0.5">
      {ITEMS.map((item) => {
        const active = item.exact ? pathname === item.href : pathname.startsWith(item.href);
        const Icon = item.icon;

        return (
          <Link
            key={item.href}
            href={item.href}
            className={cn(
              'flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors',
              active
                ? 'bg-primary/10 font-medium text-primary'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground',
            )}
          >
            <Icon className="size-4 shrink-0" />
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
