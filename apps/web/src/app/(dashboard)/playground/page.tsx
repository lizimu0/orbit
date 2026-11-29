import type { Metadata } from 'next';
import { PlaygroundView } from './playground-view';

export const metadata: Metadata = {
  title: '对话调试台',
};

export default function PlaygroundPage() {
  return <PlaygroundView />;
}
