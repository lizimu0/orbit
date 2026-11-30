'use client';

import { Button, Card, CardContent, CardHeader, CardTitle } from '@orbit/ui';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { apiClient, toErrorMessage } from '@/lib/api-client';

export default function VerifyEmailPage() {
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    setToken(new URLSearchParams(window.location.search).get('token') ?? '');
  }, []);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    apiClient
      .post<{ verified: true }>('/auth/verify-email', { token })
      .then(() => {
        if (!cancelled) setDone(true);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(toErrorMessage(cause, '验证链接无效或已过期'));
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  return (
    <main className="mx-auto flex min-h-screen max-w-md items-center px-4">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>验证邮箱</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {token === '' ? <ErrorState title="链接不完整" message="缺少验证凭据。" /> : null}
          {error ? <ErrorState title="验证失败" message={error} /> : null}
          {done ? <p className="text-sm">邮箱已验证，现在可以接受邀请。</p> : null}
          {token && !done && !error ? (
            <p className="text-sm text-muted-foreground">正在验证…</p>
          ) : null}
          <Button asChild className="w-full">
            <Link href="/login">去登录</Link>
          </Button>
        </CardContent>
      </Card>
    </main>
  );
}
