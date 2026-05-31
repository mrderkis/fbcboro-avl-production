export const dynamic = 'force-dynamic';

import { buildDemoPlan } from '@/lib/live/demo';
import { readUiConfig } from '@/lib/uiConfig';
import { LiveClient } from '../../LiveClient';

export default async function LiveShowDemoPage() {
  const uiConfig = await readUiConfig();
  // Async, force-dynamic Server Component: Date.now() runs per request, which is
  // intended (anchors the demo countdowns to "now"). The react-compiler purity
  // rule doesn't model RSC, so disable it here.
  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  return (
    <LiveClient
      initialPlan={buildDemoPlan(nowMs)}
      mode="show"
      demo
      initialLiveShowConfig={uiConfig.liveShow}
    />
  );
}
