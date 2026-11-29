import type { Metadata } from 'next';
import { BillingView } from './billing-view';

export const metadata: Metadata = {
  title: '账单管理',
};

export default function BillingPage() {
  return <BillingView />;
}
