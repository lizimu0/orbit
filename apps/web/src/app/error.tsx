'use client';

import { Button } from '@orbit/ui';
import { RotateCw } from 'lucide-react';
import Link from 'next/link';
import { useEffect } from 'react';

/**
 * 根级错误边界：任何渲染期异常都在这里兜底，避免整页白屏。
 * 注意 error.tsx 必须是客户端组件。
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // 生产环境可在这里接入前端错误上报（Sentry 等）
    console.error('[orbit] 未捕获的渲染错误', error);
  }, [error]);

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-lg font-semibold">页面出错了</h1>
      <p className="max-w-md text-sm text-muted-foreground">
        {error.message || '发生了未知错误，请重试。'}
      </p>
      <div className="flex gap-2">
        <Button onClick={reset}>
          <RotateCw aria-hidden="true" />
          重试
        </Button>
        <Button variant="outline" asChild>
          <Link href="/dashboard">回到控制台</Link>
        </Button>
      </div>
    </div>
  );
}
