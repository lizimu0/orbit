'use client';

import { Button } from '@orbit/ui';
import { AlertTriangle, RotateCw } from 'lucide-react';
import Link from 'next/link';
import { useEffect } from 'react';

/**
 * 根级错误边界：任何渲染期异常都在这里兜底，避免整页白屏。
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[orbit] 未捕获的渲染错误', error);
  }, [error]);

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-background px-6 text-center text-foreground">
      <span className="grid size-12 place-items-center rounded-2xl border border-destructive-border bg-destructive-soft text-destructive">
        <AlertTriangle className="size-5" aria-hidden="true" />
      </span>
      <h1 className="mt-5 font-serif text-2xl font-medium tracking-[-0.02em]">页面出现了异常</h1>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
        {error.message || '发生了未知的渲染错误，请尝试刷新恢复。'}
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2.5">
        <Button onClick={reset}>
          <RotateCw className="size-4" aria-hidden="true" />
          重新加载
        </Button>
        <Button variant="outline" asChild>
          <Link href="/dashboard">返回控制台</Link>
        </Button>
      </div>
    </div>
  );
}
