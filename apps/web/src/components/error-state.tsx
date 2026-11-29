'use client';

import { Button, Card, CardContent, cn } from '@orbit/ui';
import { CloudOff, RotateCw } from 'lucide-react';
import type { ReactNode } from 'react';

export interface ErrorStateProps {
  title?: string;
  message: string;
  /** inline：表单/局部警示条；card：整块内容区加载失败占位 */
  variant?: 'inline' | 'card';
  /** 重试回调；不传则不显示按钮 */
  onRetry?: () => void;
  retrying?: boolean;
  className?: string;
  children?: ReactNode;
}

/**
 * 统一错误态：后端未启动、网络失败、业务报错都走这里，
 * 保证页面不白屏，并给出「重试」出口。
 */
export function ErrorState({
  title = '加载失败',
  message,
  variant = 'inline',
  onRetry,
  retrying = false,
  className,
  children,
}: ErrorStateProps) {
  if (variant === 'card') {
    return (
      <Card className={cn('border-border bg-card', className)}>
        <CardContent className="flex flex-col items-center gap-3 px-6 py-14 text-center">
          <span className="grid size-11 place-items-center rounded-2xl border border-destructive-border bg-destructive-soft text-destructive">
            <CloudOff className="size-5" aria-hidden="true" />
          </span>
          <div className="space-y-1">
            <p className="text-sm font-semibold text-foreground">{title}</p>
            <p className="mx-auto max-w-md text-sm leading-relaxed text-muted-foreground">
              {message}
            </p>
          </div>
          {children}
          {onRetry ? (
            <Button
              variant="outline"
              size="sm"
              onClick={onRetry}
              disabled={retrying}
              className="mt-1"
            >
              <RotateCw className={cn('size-3.5', retrying && 'animate-spin')} aria-hidden="true" />
              {retrying ? '重试中…' : '重试'}
            </Button>
          ) : null}
        </CardContent>
      </Card>
    );
  }

  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col items-start gap-3 rounded-xl border border-destructive-border bg-destructive-soft p-4',
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <CloudOff className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-[#8b281e]">{title}</p>
          <p className="text-xs leading-relaxed text-[#9c2f24]/90">{message}</p>
        </div>
      </div>
      {children}
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
          <RotateCw className={cn('size-3.5', retrying && 'animate-spin')} aria-hidden="true" />
          {retrying ? '重试中…' : '重试'}
        </Button>
      ) : null}
    </div>
  );
}
