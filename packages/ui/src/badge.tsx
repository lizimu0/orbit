'use client';

import type { VariantProps } from 'class-variance-authority';
import { cva } from 'class-variance-authority';
import * as React from 'react';
import { cn } from './cn';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-tight tracking-[0.01em] transition-colors',
  {
    variants: {
      variant: {
        default: 'border-brand-200/80 bg-brand-50 text-brand-700',
        secondary: 'border-transparent bg-muted text-muted-foreground',
        outline: 'border-border-strong bg-transparent text-foreground',
        success: 'border-[#cbe6d6] bg-[#ecf6f0] text-[#1e6b45]',
        warning: 'border-[#f3dfb5] bg-[#fdf5e6] text-[#9a5b13]',
        destructive: 'border-[#f5cfcb] bg-[#fdeeec] text-[#b33a2e]',
        info: 'border-[#cfe0f0] bg-[#eef3f8] text-[#2b5682]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>['variant']>;

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(
  ({ className, variant, ...props }, ref) => (
    <span ref={ref} className={cn(badgeVariants({ variant }), className)} {...props} />
  ),
);
Badge.displayName = 'Badge';

export { badgeVariants };
