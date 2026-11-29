import type { Metadata } from 'next';
import { AdminPlansView } from './plans-view';

export const metadata: Metadata = {
  title: '套餐管理',
};

export default function AdminPlansPage() {
  return <AdminPlansView />;
}
