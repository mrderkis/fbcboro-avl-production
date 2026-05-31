export const dynamic = 'force-dynamic';

import { assembleLivePlan } from '@/lib/live/assemble';
import { readUiConfig } from '@/lib/uiConfig';
import { LiveClient } from '../LiveClient';

export default async function LiveShowPage() {
  const [plan, uiConfig] = await Promise.all([assembleLivePlan(), readUiConfig()]);
  return <LiveClient initialPlan={plan} mode="show" initialLiveShowConfig={uiConfig.liveShow} />;
}
