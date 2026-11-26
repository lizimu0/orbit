'use client';

import { Button, cn } from '@orbit/ui';
import { CloudOff, RotateCw } from 'lucide-react';
import type { ReactNode } from 'react';

export interface ErrorStateProps {
  title?: string;
  message: string;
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
  onRetry,
  retrying = false,
  className,
  children,
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col items-start gap-3 rounded-card border border-red-200 bg-red-50/60 p-4',
        className,
      )}
    >
      <div className="flex items-start gap-3">
        <CloudOff className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-red-900">{title}</p>
          <p className="text-sm text-red-800/80">{message}</p>
        </div>
      </div>
      {children}
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
          <RotateCw className={cn(retrying && 'animate-spin')} aria-hidden="true" />
          {retrying ? '重试中…' : '重试'}
        </Button>
      ) : null}
    </div>
  );
}
