'use client';

import { ChevronDown } from 'lucide-react';
import * as React from 'react';
import { cn } from './cn';

export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  size?: 'sm' | 'md';
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ className, size = 'md', children, ...props }, ref) => (
    <div className="relative inline-flex w-full items-center">
      <select
        ref={ref}
        className={cn(
          'w-full appearance-none rounded-lg border border-input bg-card pr-8 text-foreground',
          'shadow-[0_1px_2px_rgba(25,24,21,0.025)] transition-colors',
          'hover:border-border-strong focus-visible:border-accent/65 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-accent/15',
          'disabled:cursor-not-allowed disabled:bg-surface disabled:opacity-60',
          size === 'sm' ? 'h-8 px-2.5 text-xs' : 'h-10 px-3 text-sm',
          className,
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown
        className="pointer-events-none absolute right-2.5 size-4 text-muted-foreground"
        aria-hidden="true"
      />
    </div>
  ),
);
Select.displayName = 'Select';
