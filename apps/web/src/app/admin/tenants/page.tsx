import type { Metadata } from 'next';
import { AdminTenantsView } from './tenants-view';

export const metadata: Metadata = {
  title: '租户管理',
};

export default function AdminTenantsPage() {
  return <AdminTenantsView />;
}
