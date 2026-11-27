'use client';

import * as React from 'react';
import { cn } from './cn';

export type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement>;

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        'flex min-h-20 w-full rounded-lg border border-input bg-card px-3.5 py-2.5 text-sm leading-relaxed text-foreground',
        'shadow-[0_1px_2px_rgba(25,24,21,0.025)] transition-colors placeholder:text-muted-foreground/70',
        'hover:border-border-strong focus-visible:border-accent/65 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-accent/15',
        'disabled:cursor-not-allowed disabled:bg-surface disabled:opacity-60',
        'aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:ring-destructive/20',
        className,
      )}
      {...props}
    />
  ),
);
Textarea.displayName = 'Textarea';
