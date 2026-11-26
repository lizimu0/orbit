'use client';

import { LoaderCircle } from 'lucide-react';
import * as React from 'react';
import { cn } from './cn';

export interface SpinnerProps extends React.HTMLAttributes<HTMLSpanElement> {
  /** 尺寸，默认跟随字号（size-4） */
  size?: 'sm' | 'md' | 'lg';
  /** 无障碍标签，默认「加载中」 */
  label?: string;
}

const SIZE_CLASSES: Record<NonNullable<SpinnerProps['size']>, string> = {
  sm: 'size-3',
  md: 'size-4',
  lg: 'size-6',
};

export const Spinner = React.forwardRef<HTMLSpanElement, SpinnerProps>(
  ({ className, size = 'md', label = '加载中', ...props }, ref) => (
    <span
      ref={ref}
      role="status"
      aria-label={label}
      className={cn('inline-flex', className)}
      {...props}
    >
      <LoaderCircle
        className={cn('animate-spin text-current', SIZE_CLASSES[size])}
        aria-hidden="true"
      />
    </span>
  ),
);
Spinner.displayName = 'Spinner';
