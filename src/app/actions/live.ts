'use server';

import { revalidatePath } from 'next/cache';
import { getIo } from '@/lib/io-singleton';
import { assembleLivePlan, readCurrentPlanMeta } from '@/lib/live/assemble';
import { persistRunState } from '@/lib/live/runtimeStore';
import type { LivePlan, RunState } from '@/lib/live/types';

/** Broadcast the freshly-assembled plan so every operator/show browser syncs. */
function broadcast(plan: LivePlan): void {
  getIo()?.emit('live:update', plan);
}

/** Load the current assembled plan (PCO order of service + stored state). */
export async function loadLivePlanAction(): Promise<LivePlan> {
  return assembleLivePlan();
}

/**
 * Persist a run's full mutable state (cue timestamps, skips, end time) — the
 * result of the operator-driven pure engine — then re-assemble + broadcast so
 * all open browsers converge. The client owns the engine; the server only
 * stores the state and fans out the assembled result.
 */
export async function saveRunAction(
  serviceId: string,
  state: RunState,
): Promise<{ success: boolean; plan?: LivePlan; error?: string }> {
  try {
    const { planId } = await readCurrentPlanMeta();
    await persistRunState(planId || 'static', serviceId, state);
    const plan = await assembleLivePlan();
    broadcast(plan);
    revalidatePath('/live');
    revalidatePath('/live/show');
    return { success: true, plan };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}
