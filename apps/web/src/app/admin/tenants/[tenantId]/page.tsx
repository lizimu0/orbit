import type { Metadata } from 'next';
import { AdminTenantDetailView } from './tenant-detail-view';

export const metadata: Metadata = {
  title: '租户详情',
};

export default function AdminTenantDetailPage() {
  return <AdminTenantDetailView />;
}
