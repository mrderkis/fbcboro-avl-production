export const dynamic = 'force-dynamic';

import { buildDemoPlan } from '@/lib/live/demo';
import { readUiConfig } from '@/lib/uiConfig';
import { LiveClient } from '../LiveClient';

export default async function LiveOperatorDemoPage() {
  const uiConfig = await readUiConfig();
  return (
    <LiveClient
      initialPlan={buildDemoPlan(Date.now())}
      mode="operate"
      demo
      initialLiveShowConfig={uiConfig.liveShow}
    />
  );
}
