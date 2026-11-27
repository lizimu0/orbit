'use client';

import { cn } from '@orbit/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { NAV_ITEMS } from '@/lib/nav';

export interface SidebarNavProps {
  onNavigate?: () => void;
}

const NAV_SECTIONS = [
  { label: '核心工作台', items: NAV_ITEMS.slice(0, 5) },
  { label: '运行与计量', items: NAV_ITEMS.slice(5, 8) },
  { label: '治理与配置', items: NAV_ITEMS.slice(8) },
] as const;

export function SidebarNav({ onNavigate }: SidebarNavProps) {
  const pathname = usePathname();

  return (
    <nav className="space-y-6 px-3" aria-label="主导航">
      {NAV_SECTIONS.map((section) => (
        <div key={section.label}>
          <p className="mb-1.5 px-2.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground/80">
            {section.label}
          </p>
          <div className="space-y-0.5">
            {section.items.map((item) => {
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={onNavigate}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'group relative flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] transition-all duration-150',
                    active
                      ? 'bg-card font-medium text-foreground shadow-[0_1px_2px_rgba(25,24,21,0.06)] ring-1 ring-border/80'
                      : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground',
                  )}
                >
                  <item.icon
                    className={cn(
                      'size-4 shrink-0 transition-colors',
                      active
                        ? 'text-accent'
                        : 'text-muted-foreground/80 group-hover:text-foreground',
                    )}
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span className="truncate">{item.label}</span>
                  {item.ready ? null : (
                    <span className="ml-auto rounded-md bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      待接入
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}
