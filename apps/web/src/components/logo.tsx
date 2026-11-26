import { Orbit } from 'lucide-react';
import Link from 'next/link';
import type { ComponentPropsWithoutRef } from 'react';
import { cn } from '@orbit/ui';

export interface LogoProps extends ComponentPropsWithoutRef<'span'> {
  /** 是否带文字，默认带 */
  withText?: boolean;
}

/** 品牌标识：图标 + 文字，登录页 / 侧边栏 / 落地页共用 */
export function Logo({ className, withText = true, ...props }: LogoProps) {
  return (
    <span className={cn('inline-flex items-center gap-2 font-semibold', className)} {...props}>
      <span className="grid size-8 place-items-center rounded-lg bg-brand-600 text-white">
        <Orbit className="size-4" aria-hidden="true" />
      </span>
      {withText ? <span className="text-base tracking-tight">Orbit</span> : null}
    </span>
  );
}

/** 可点击的 Logo，跳首页 */
export function LogoLink({ className }: { className?: string }) {
  return (
    <Link href="/" className={cn('inline-flex items-center', className)} aria-label="Orbit 首页">
      <Logo />
    </Link>
  );
}
