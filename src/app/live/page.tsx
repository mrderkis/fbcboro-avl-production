export const dynamic = 'force-dynamic';

import { assembleLivePlan } from '@/lib/live/assemble';
import { LiveClient } from './LiveClient';

export default async function LivePage() {
  const plan = await assembleLivePlan();
  return <LiveClient initialPlan={plan} mode="operate" />;
}
