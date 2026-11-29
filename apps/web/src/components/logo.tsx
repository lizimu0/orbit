import { cn } from '@orbit/ui';
import Link from 'next/link';
import type { ComponentPropsWithoutRef } from 'react';

export interface LogoProps extends ComponentPropsWithoutRef<'span'> {
  /** 是否带文字，默认带 */
  withText?: boolean;
  /** 尺寸变体 */
  size?: 'sm' | 'md';
}

/** 品牌标识：简约几何轨道图标 + 文字，登录页 / 侧边栏 / 落地页共用 */
export function Logo({ className, withText = true, size = 'md', ...props }: LogoProps) {
  const iconBoxSize = size === 'sm' ? 'size-7 rounded-lg' : 'size-8 rounded-lg';
  const textSize = size === 'sm' ? 'text-[15px]' : 'text-[17px]';

  return (
    <span className={cn('inline-flex items-center gap-2.5 font-semibold', className)} {...props}>
      <span
        className={cn(
          'relative grid place-items-center bg-ink text-primary-foreground shadow-[0_1px_2px_rgba(25,24,21,0.16)]',
          iconBoxSize,
        )}
      >
        <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="7.25" stroke="currentColor" strokeWidth="1.75" />
          <ellipse
            cx="12"
            cy="12"
            rx="10"
            ry="4.2"
            transform="rotate(-28 12 12)"
            stroke="currentColor"
            strokeOpacity="0.45"
            strokeWidth="1.25"
          />
          <circle cx="12" cy="12" r="2.35" fill="#c96442" />
        </svg>
      </span>
      {withText ? (
        <span className={cn('tracking-[-0.03em] text-foreground', textSize)}>Orbit</span>
      ) : null}
    </span>
  );
}

/** 可点击的 Logo，跳首页 */
export function LogoLink({ className, size = 'md' }: { className?: string; size?: 'sm' | 'md' }) {
  return (
    <Link href="/" className={cn('inline-flex items-center', className)} aria-label="Orbit 首页">
      <Logo size={size} />
    </Link>
  );
}
