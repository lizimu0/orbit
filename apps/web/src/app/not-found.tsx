import { Button } from '@orbit/ui';
import Link from 'next/link';
import { LogoLink } from '@/components/logo';

export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-background px-6 text-center text-foreground">
      <LogoLink className="mb-8" />
      <p className="font-mono text-xs uppercase tracking-[0.16em] text-accent">404 · Not Found</p>
      <h1 className="mt-3 font-serif text-3xl font-medium tracking-[-0.02em]">页面不存在</h1>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
        你访问的链接可能已失效，或对应资源已被移除。
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2.5">
        <Button asChild>
          <Link href="/">返回首页</Link>
        </Button>
        <Button variant="outline" asChild>
          <Link href="/dashboard">打开控制台</Link>
        </Button>
      </div>
    </div>
  );
}
