'use client';

import { Slot } from '@radix-ui/react-slot';
import type { VariantProps } from 'class-variance-authority';
import { cva } from 'class-variance-authority';
import * as React from 'react';
import { cn } from './cn';

/** 按钮变体：与温润编辑风设计 token 配套 */
const buttonVariants = cva(
  [
    'inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-lg',
    'font-medium tracking-[-0.01em] transition-all duration-150 active:translate-y-px',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/35 focus-visible:ring-offset-2 focus-visible:ring-offset-background',
    'disabled:pointer-events-none disabled:opacity-50',
    '[&_svg]:size-4 [&_svg]:shrink-0',
  ],
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-[0_1px_2px_rgba(25,24,21,0.12)] hover:bg-[#302c27]',
        accent:
          'bg-accent text-accent-foreground shadow-[0_1px_2px_rgba(201,100,66,0.22)] hover:bg-[#b55535]',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-[#e5e0d5]',
        outline:
          'border border-input bg-card text-foreground shadow-[0_1px_2px_rgba(25,24,21,0.03)] hover:border-border-strong hover:bg-surface',
        ghost: 'bg-transparent text-foreground hover:bg-muted/75',
        destructive:
          'bg-destructive text-destructive-foreground shadow-[0_1px_2px_rgba(196,62,50,0.18)] hover:bg-[#ad3429]',
      },
      size: {
        xs: 'h-7 rounded-md px-2.5 text-xs',
        sm: 'h-8 px-3 text-xs',
        md: 'h-9 px-4 text-sm',
        lg: 'h-11 rounded-xl px-5 text-sm',
        icon: 'size-9',
        'icon-sm': 'size-8',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'md',
    },
  },
);

export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>['variant']>;
export type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>['size']>;

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  /** 把样式透传给唯一子元素（例如 <a> / <Link>），不再渲染 <button> */
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type, ...props }, ref) => {
    const Component = asChild ? Slot : 'button';
    return (
      <Component
        ref={ref}
        // 默认 type="button"：避免在表单里被当作隐式提交按钮
        type={asChild ? type : (type ?? 'button')}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';

export { buttonVariants };
