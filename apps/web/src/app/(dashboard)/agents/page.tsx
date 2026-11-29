import type { Metadata } from 'next';
import { AgentsView } from './agents-view';

export const metadata: Metadata = {
  title: 'Agent 编排',
};

export default function AgentsPage() {
  return <AgentsView />;
}
