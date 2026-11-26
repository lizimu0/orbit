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
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { ErrorState } from '@/components/error-state';
import { apiClient, setAccessToken, toErrorMessage } from '@/lib/api-client';
import { normalizeAuthSession } from '@/lib/api-types';
import { registerSchema, toFieldErrors } from '@/lib/validation';

export function RegisterForm() {
  const router = useRouter();

  const [email, setEmail] = useState('');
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
      router.push('/dashboard');
      router.refresh();
    } catch (error) {
      setErrorMessage(toErrorMessage(error, '注册失败，请稍后重试'));
      setPending(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-xl">创建账号</CardTitle>
        <CardDescription>注册即创建一个属于你的团队空间</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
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
              <p className="text-xs text-red-600">{fieldErrors.tenantName}</p>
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
            {fieldErrors.name ? <p className="text-xs text-red-600">{fieldErrors.name}</p> : null}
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
            {fieldErrors.email ? <p className="text-xs text-red-600">{fieldErrors.email}</p> : null}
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
              <p className="text-xs text-red-600">{fieldErrors.password}</p>
            ) : null}
          </div>

          <Button type="submit" className="w-full" disabled={pending}>
            {pending ? <Spinner size="sm" /> : null}
            {pending ? '创建中…' : '创建账号'}
          </Button>
        </form>

        <p className="mt-4 text-center text-xs text-muted-foreground">
          已有账号？
          <Link href="/login" className="ml-1 font-medium text-brand-600 hover:underline">
            去登录
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
