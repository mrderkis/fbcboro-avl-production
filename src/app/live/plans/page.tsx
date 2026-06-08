export const dynamic = 'force-dynamic';

import { readRuntime } from '@/lib/live/runtimeStore';
import { readCurrentPlanMeta } from '@/lib/live/assemble';
import { PlansClient } from './PlansClient';

export default async function LivePlansPage() {
  const [runtime, meta] = await Promise.all([readRuntime(), readCurrentPlanMeta()]);
  // The authoritative "current" plan is whatever data-pool.json resolves to right
  // now (what the live displays use) — not the runtime file's possibly-stale
  // currentPlanId, which only updates after an assemble has run on this build.
  const currentPlanId = meta.planId || runtime.currentPlanId;
  return <PlansClient initialRuntime={runtime} currentPlanId={currentPlanId} />;
}
