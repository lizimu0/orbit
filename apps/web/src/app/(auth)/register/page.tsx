import type { Metadata } from 'next';
import { Suspense } from 'react';
import { RegisterForm } from './register-form';

export const metadata: Metadata = {
  title: '注册',
};

export default function RegisterPage() {
  return (
    <Suspense fallback={<div className="h-[460px] animate-pulse rounded-panel bg-surface" />}>
      <RegisterForm />
    </Suspense>
  );
}
