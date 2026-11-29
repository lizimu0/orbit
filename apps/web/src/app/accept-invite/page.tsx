import type { Metadata } from 'next';
import { AcceptInviteView } from './accept-invite-view';

export const metadata: Metadata = {
  title: '接受邀请',
};

export default function AcceptInvitePage() {
  return <AcceptInviteView />;
}
