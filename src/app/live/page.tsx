export const dynamic = 'force-dynamic';

import { assembleLivePlan } from '@/lib/live/assemble';
import { readUiConfig } from '@/lib/uiConfig';
import { LiveClient } from './LiveClient';

export default async function LivePage() {
  const [plan, uiConfig] = await Promise.all([assembleLivePlan(), readUiConfig()]);
  return <LiveClient initialPlan={plan} mode="operate" initialLiveShowConfig={uiConfig.liveShow} />;
}
