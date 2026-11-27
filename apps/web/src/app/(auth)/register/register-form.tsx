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
import { registerSchema, toFieldErrors } from '@/lib/validation';

function sanitizeNextPath(raw: string | null): string {
  if (!raw?.startsWith('/') || raw.startsWith('//')) return '/dashboard';
  return raw;
}

export function RegisterForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = sanitizeNextPath(searchParams.get('next'));
  const prefillEmail = searchParams.get('email') ?? '';

  const [email, setEmail] = useState(prefillEmail);
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [tenantName, setTenantName] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    const parsed = registerSchema.safeParse({ email, password, name, tenantName });
    if (!parsed.success) {
      setFieldErrors(toFieldErrors(parsed.error));
      return;
    }
    setFieldErrors({});
    setPending(true);

    try {
      const payload = {
        email: parsed.data.email,
        password: parsed.data.password,
        tenantName: parsed.data.tenantName,
        ...(parsed.data.name ? { name: parsed.data.name } : {}),
      };
      const data = await apiClient.post<unknown>('/auth/register', payload);
      setAccessToken(normalizeAuthSession(data).accessToken);
      router.push(nextPath as Parameters<typeof router.push>[0]);
      router.refresh();
    } catch (error) {
      setErrorMessage(toErrorMessage(error, '注册失败，请稍后重试'));
      setPending(false);
    }
  }

  return (
    <Card className="border-border bg-card shadow-[0_12px_36px_-18px_rgba(25,24,21,0.12)]">
      <CardHeader className="pb-5">
        <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-accent">
          Create Workspace
        </p>
        <CardTitle className="mt-1 font-serif text-2xl font-medium tracking-[-0.02em]">
          创建工作空间
        </CardTitle>
        <CardDescription>注册账号并初始化一个属于你的团队空间</CardDescription>
      </CardHeader>

      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
          {errorMessage ? <ErrorState title="注册失败" message={errorMessage} /> : null}

          <div className="space-y-1.5">
            <Label htmlFor="tenantName">团队名称</Label>
            <Input
              id="tenantName"
              name="tenantName"
              placeholder="例如：星尘科技"
              value={tenantName}
              onChange={(event) => setTenantName(event.target.value)}
              aria-invalid={Boolean(fieldErrors.tenantName)}
              disabled={pending}
            />
            {fieldErrors.tenantName ? (
              <p className="text-xs text-destructive">{fieldErrors.tenantName}</p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="name">昵称（选填）</Label>
            <Input
              id="name"
              name="name"
              autoComplete="nickname"
              placeholder="怎么称呼你"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={pending}
            />
            {fieldErrors.name ? (
              <p className="text-xs text-destructive">{fieldErrors.name}</p>
            ) : null}
          </div>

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
              autoComplete="new-password"
              placeholder="至少 8 位"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              aria-invalid={Boolean(fieldErrors.password)}
              disabled={pending}
            />
            {fieldErrors.password ? (
              <p className="text-xs text-destructive">{fieldErrors.password}</p>
            ) : null}
          </div>

          <Button type="submit" size="lg" className="mt-2 w-full" disabled={pending}>
            {pending ? <Spinner size="sm" /> : null}
            {pending ? '创建中…' : '创建账号并进入'}
          </Button>
        </form>

        <p className="mt-6 text-center text-xs text-muted-foreground">
          已有账号？
          <Link href="/login" className="ml-1 font-medium text-accent hover:underline">
            直接登录
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
