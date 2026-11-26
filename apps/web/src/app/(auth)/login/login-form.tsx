'use client';

import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Spinner,
} from '@orbit/ui';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { apiClient, setAccessToken, toErrorMessage } from '@/lib/api-client';
import { normalizeAuthSession } from '@/lib/api-types';
import { loginSchema, toFieldErrors } from '@/lib/validation';

export function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = searchParams.get('next') ?? '/dashboard';

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      setFieldErrors(toFieldErrors(parsed.error));
      return;
    }
    setFieldErrors({});
    setPending(true);

    try {
      const data = await apiClient.post<unknown>('/auth/login', parsed.data);
      // cookie 由后端 set，这里只把 accessToken 放进内存供显式头使用
      setAccessToken(normalizeAuthSession(data).accessToken);
      router.push(nextPath);
      // 让 RSC 重新取一次身份（cookie 已更新）
      router.refresh();
    } catch (error) {
      setErrorMessage(toErrorMessage(error, '登录失败，请检查邮箱与密码'));
      setPending(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-xl">登录 Orbit</CardTitle>
        <CardDescription>使用邮箱和密码进入控制台</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          {errorMessage ? <ErrorState title="登录失败" message={errorMessage} /> : null}

          <div className="space-y-1.5">
            <Label htmlFor="email">邮箱</Label>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              placeholder="you@company.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              aria-invalid={Boolean(fieldErrors.email)}
              disabled={pending}
            />
            {fieldErrors.email ? <p className="text-xs text-red-600">{fieldErrors.email}</p> : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="password">密码</Label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              placeholder="至少 8 位"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              aria-invalid={Boolean(fieldErrors.password)}
              disabled={pending}
            />
            {fieldErrors.password ? (
              <p className="text-xs text-red-600">{fieldErrors.password}</p>
            ) : null}
          </div>

          <Button type="submit" className="w-full" disabled={pending}>
            {pending ? <Spinner size="sm" /> : null}
            {pending ? '登录中…' : '登录'}
          </Button>
        </form>

        <p className="mt-4 text-center text-xs text-muted-foreground">
          还没有账号？
          <Link href="/register" className="ml-1 font-medium text-brand-600 hover:underline">
            免费注册
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
