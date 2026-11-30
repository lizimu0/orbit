'use client';

import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from '@orbit/ui';
import Link from 'next/link';
import { useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { apiClient, toErrorMessage } from '@/lib/api-client';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      await apiClient.post('/auth/forgot-password', { email });
      setSent(true);
    } catch (cause) {
      setError(toErrorMessage(cause, '发送失败'));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md items-center px-4">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>重置密码</CardTitle>
        </CardHeader>
        <CardContent>
          {sent ? (
            <p className="text-sm">
              如果这个邮箱已注册，重置链接已经发出。没有收到时，请让管理员检查 SMTP。
            </p>
          ) : (
            <form onSubmit={onSubmit} className="space-y-4">
              {error ? <ErrorState title="发送失败" message={error} /> : null}
              <div className="space-y-1.5">
                <Label htmlFor="email">邮箱</Label>
                <Input
                  id="email"
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                  disabled={pending}
                />
              </div>
              <Button type="submit" className="w-full" disabled={pending}>
                发送重置链接
              </Button>
            </form>
          )}
          <p className="mt-4 text-center text-xs">
            <Link href="/login" className="underline-offset-2 hover:underline">
              返回登录
            </Link>
          </p>
        </CardContent>
      </Card>
    </main>
  );
}
