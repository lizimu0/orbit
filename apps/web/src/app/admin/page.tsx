import type { Metadata } from 'next';
import { AdminOverviewView } from './overview-view';

export const metadata: Metadata = {
  title: '平台概览',
};

export default function AdminOverviewPage() {
  return <AdminOverviewView />;
}
