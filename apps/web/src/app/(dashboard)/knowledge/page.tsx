import type { Metadata } from 'next';
import { KnowledgeView } from './knowledge-view';

export const metadata: Metadata = {
  title: '知识库',
};

export default function KnowledgePage() {
  return <KnowledgeView />;
}
