'use client';

import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from '@orbit/ui';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { apiClient, toErrorMessage } from '@/lib/api-client';

export default function ResetPasswordPage() {
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setToken(new URLSearchParams(window.location.search).get('token') ?? '');
  }, []);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      await apiClient.post('/auth/reset-password', { token, password });
      setDone(true);
    } catch (cause) {
      setError(toErrorMessage(cause, '重置失败'));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md items-center px-4">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>设置新密码</CardTitle>
        </CardHeader>
        <CardContent>
          {done ? (
            <p className="text-sm">密码已更新，请用新密码登录。旧会话已全部退出。</p>
          ) : (
            <form onSubmit={onSubmit} className="space-y-4">
              {!token ? <ErrorState title="链接不完整" message="缺少重置凭据。" /> : null}
              {error ? <ErrorState title="重置失败" message={error} /> : null}
              <div className="space-y-1.5">
                <Label htmlFor="password">新密码</Label>
                <Input
                  id="password"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  minLength={12}
                  required
                  disabled={pending || !token}
                />
              </div>
              <Button type="submit" className="w-full" disabled={pending || !token}>
                保存密码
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
