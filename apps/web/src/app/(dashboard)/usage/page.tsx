import type { Metadata } from 'next';
import { UsageView } from './usage-view';

export const metadata: Metadata = {
  title: '用量分析',
};

export default function UsagePage() {
  return <UsageView />;
}
