export const dynamic = 'force-dynamic';

import { buildDemoPlan } from '@/lib/live/demo';
import { readUiConfig } from '@/lib/uiConfig';
import { LiveClient } from '../LiveClient';

export default async function LiveOperatorDemoPage() {
  const uiConfig = await readUiConfig();
  // See note in /live/show/demo: per-request Date.now() in an async RSC is fine.
  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  return (
    <LiveClient
      initialPlan={buildDemoPlan(nowMs)}
      mode="operate"
      demo
      initialLiveShowConfig={uiConfig.liveShow}
    />
  );
}
