import { Button } from '@orbit/ui';
import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="text-sm font-medium text-brand-600">404</p>
      <h1 className="text-lg font-semibold">页面不存在</h1>
      <p className="max-w-md text-sm text-muted-foreground">
        链接可能已失效，或者该资源已被删除。
      </p>
      <div className="flex gap-2">
        <Button asChild>
          <Link href="/">返回首页</Link>
        </Button>
        <Button variant="outline" asChild>
          <Link href="/dashboard">控制台</Link>
        </Button>
      </div>
    </div>
  );
}
