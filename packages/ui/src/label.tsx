'use client';

import * as React from 'react';
import { cn } from './cn';

export type LabelProps = React.LabelHTMLAttributes<HTMLLabelElement>;

/**
 * 表单标签。
 *
 * 关于 a11y：`<label>` 必须关联到某个控件（`htmlFor` 或包裹控件）。
 * 本组件是**受控包装器**——`htmlFor` 由调用方通过 props 传入，
 * 静态分析看不到这一点所以会误报 noLabelWithoutControl。
 * 使用约定见 @orbit/ui 的文档：`<Label htmlFor="email">邮箱</Label>`。
 */
export const Label = React.forwardRef<HTMLLabelElement, LabelProps>(
  ({ className, ...props }, ref) => (
    // biome-ignore lint/a11y/noLabelWithoutControl: htmlFor 由调用方传入，见组件文档
    <label
      ref={ref}
      className={cn(
        'text-sm font-medium leading-none text-foreground',
        'peer-disabled:cursor-not-allowed peer-disabled:opacity-70',
        className,
      )}
      {...props}
    />
  ),
);
Label.displayName = 'Label';
