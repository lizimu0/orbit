import type { Metadata } from 'next';
import { Suspense } from 'react';
import { LoginForm } from './login-form';

export const metadata: Metadata = {
  title: '登录',
};

export default function LoginPage() {
  // useSearchParams 需要 Suspense 边界，否则静态渲染阶段会报错
  return (
    <Suspense fallback={<div className="h-96 animate-pulse rounded-panel bg-surface" />}>
      <LoginForm />
    </Suspense>
  );
}
