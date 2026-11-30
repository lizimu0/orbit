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
import { sanitizeNextPath } from '@/lib/safe-redirect';
import { loginSchema, toFieldErrors } from '@/lib/validation';

export function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = sanitizeNextPath(searchParams.get('next'));
  const prefillEmail = searchParams.get('email') ?? '';

  const [email, setEmail] = useState(prefillEmail);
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
      setAccessToken(normalizeAuthSession(data).accessToken);
      router.push(nextPath as Parameters<typeof router.push>[0]);
      router.refresh();
    } catch (error) {
      setErrorMessage(toErrorMessage(error, '登录失败，请检查邮箱与密码'));
      setPending(false);
    }
  }

  return (
    <Card className="border-border bg-card shadow-[0_12px_36px_-18px_rgba(25,24,21,0.12)]">
      <CardHeader className="pb-5">
        <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-accent">Sign In</p>
        <CardTitle className="mt-1 font-serif text-2xl font-medium tracking-[-0.02em]">
          欢迎回到 Orbit
        </CardTitle>
        <CardDescription>登录工作空间，继续构建你的知识库与智能体</CardDescription>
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
            {fieldErrors.email ? (
              <p className="text-xs text-destructive">{fieldErrors.email}</p>
            ) : null}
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
              <p className="text-xs text-destructive">{fieldErrors.password}</p>
            ) : null}
            <p className="text-right text-xs">
              <Link
                href="/forgot-password"
                className="text-muted-foreground underline-offset-2 hover:underline"
              >
                忘记密码
              </Link>
            </p>
          </div>

          <Button type="submit" size="lg" className="mt-1 w-full" disabled={pending}>
            {pending ? <Spinner size="sm" /> : null}
            {pending ? '登录中…' : '登录'}
          </Button>
        </form>

        <p className="mt-6 text-center text-xs text-muted-foreground">
          还没有账号？
          <Link href="/register" className="ml-1 font-medium text-accent hover:underline">
            免费创建工作空间
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
