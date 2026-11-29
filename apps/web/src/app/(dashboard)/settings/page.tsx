import type { Metadata } from 'next';
import { SettingsView } from './settings-view';

export const metadata: Metadata = {
  title: '工作区设置',
};

export default function SettingsPage() {
  return <SettingsView />;
}
