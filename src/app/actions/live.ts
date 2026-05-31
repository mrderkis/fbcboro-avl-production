'use server';

import { revalidatePath } from 'next/cache';
import { getIo } from '@/lib/io-singleton';
import { assembleLivePlan, readCurrentPlanMeta } from '@/lib/live/assemble';
import { persistRunActualStarts } from '@/lib/live/runtimeStore';
import type { ActualStarts, LivePlan } from '@/lib/live/types';

/** Broadcast the freshly-assembled plan so every operator/show browser syncs. */
function broadcast(plan: LivePlan): void {
  getIo()?.emit('live:update', plan);
}

/** Load the current assembled plan (PCO order of service + stored cues). */
export async function loadLivePlanAction(): Promise<LivePlan> {
  return assembleLivePlan();
}

/**
 * Persist a run's actual-start map (the operator-driven state machine result),
 * then re-assemble + broadcast so all open browsers converge. The client owns
 * the pure engine; the server only stores timestamps and fans out the result.
 */
export async function saveRunAction(
  serviceId: string,
  actualStarts: ActualStarts,
): Promise<{ success: boolean; plan?: LivePlan; error?: string }> {
  try {
    const { planId } = await readCurrentPlanMeta();
    await persistRunActualStarts(planId || 'static', serviceId, actualStarts);
    const plan = await assembleLivePlan();
    broadcast(plan);
    revalidatePath('/live');
    revalidatePath('/live/show');
    return { success: true, plan };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}
