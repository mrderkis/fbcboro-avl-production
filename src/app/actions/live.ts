'use server';

import { getIo } from '@/lib/io-singleton';
import { assembleLivePlan, readCurrentPlanMeta } from '@/lib/live/assemble';
import { persistRunState } from '@/lib/live/runtimeStore';
import type { LivePlan, RunState } from '@/lib/live/types';

/** Load the current assembled plan (PCO order of service + stored state). */
export async function loadLivePlanAction(): Promise<LivePlan> {
  return assembleLivePlan();
}

/**
 * Persist a run's mutable state (cue timestamps, skips, end time) and fan it out.
 *
 * REAL-TIME: an operator action only ever changes RUN STATE — never the order of
 * service — so we broadcast the lightweight `live:run` delta FIRST, before any
 * disk write or PCO work. Every open window merges it instantly. We then persist
 * to disk (so a reload/reconnect can restore it). The order of service itself is
 * refreshed separately by each client's 60s poll + on-connect load, so there's
 * no need to re-assemble (which can touch PCO) on this hot path.
 */
export async function saveRunAction(
  serviceId: string,
  state: RunState,
): Promise<{ success: boolean; error?: string }> {
  // Fire the delta immediately — this is what makes other windows update live.
  getIo()?.emit('live:run', { serviceId, state });
  try {
    const { planId } = await readCurrentPlanMeta();
    await persistRunState(planId || 'static', serviceId, state);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}
