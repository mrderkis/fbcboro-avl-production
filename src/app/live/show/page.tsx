export const dynamic = 'force-dynamic';

import { assembleLivePlan } from '@/lib/live/assemble';
import { LiveClient } from '../LiveClient';

export default async function LiveShowPage() {
  const plan = await assembleLivePlan();
  return <LiveClient initialPlan={plan} mode="show" />;
}
