'use server';

import { getIo } from '@/lib/io-singleton';
import { assembleLivePlan, readCurrentPlanMeta } from '@/lib/live/assemble';
import {
  persistRunState, readRuntime, setServiceHidden, setItemActualStart, type LiveRuntime,
} from '@/lib/live/runtimeStore';
import type { RunState } from '@/lib/live/types';

/** Load the current assembled plan (PCO order of service + stored state). */
export async function loadLivePlanAction() {
  return assembleLivePlan();
}

/** Load the full archive (all recorded plans + runs) for the plans dashboard. */
export async function loadRuntimeArchiveAction(): Promise<LiveRuntime> {
  return readRuntime();
}

/** Show/hide a service on the live displays (plans dashboard toggle). */
export async function setServiceHiddenAction(
  planId: string,
  serviceId: string,
  hidden: boolean,
): Promise<{ success: boolean; runtime?: LiveRuntime; error?: string }> {
  try {
    const runtime = await setServiceHidden(planId, serviceId, hidden);
    getIo()?.emit('live:update', await assembleLivePlan());
    return { success: true, runtime };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Failed' };
  }
}

/** Edit one item's actual-start time (ISO) for a service; null clears it. */
export async function setItemTimeAction(
  planId: string,
  serviceId: string,
  itemId: string,
  iso: string | null,
): Promise<{ success: boolean; runtime?: LiveRuntime; error?: string }> {
  try {
    const runtime = await setItemActualStart(planId, serviceId, itemId, iso);
    getIo()?.emit('live:update', await assembleLivePlan());
    return { success: true, runtime };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Failed' };
  }
}

/** Reset (clear) one service's recorded run state. */
export async function resetServiceRunAction(
  planId: string,
  serviceId: string,
): Promise<{ success: boolean; runtime?: LiveRuntime; error?: string }> {
  try {
    await persistRunState(planId, serviceId, { actualStarts: {}, skippedIds: [] });
    const runtime = await readRuntime();
    getIo()?.emit('live:update', await assembleLivePlan());
    return { success: true, runtime };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Failed' };
  }
}

/**
 * Persist a run's mutable state (cue timestamps, skips, end time) and fan it out.
 *
 * REAL-TIME, two emits — order matters:
 *  1. `live:run` { serviceId, state } — fired FIRST, before any disk/PCO work, so
 *     windows on the current bundle merge the delta instantly (true real-time
 *     Next/Skip/End).
 *  2. `live:update` <full plan> — fired AFTER persisting + assembling, for
 *     windows still on an older bundle that only listen for the full-plan event
 *     (e.g. kiosk displays that weren't hard-refreshed) and as a correctness
 *     backstop. Assemble is cache-backed, so this is cheap once warm.
 *
 * An operator action only changes run state, never the order of service; the
 * rundown itself is refreshed by each client's on-connect load + 60s poll.
 */
export async function saveRunAction(
  serviceId: string,
  state: RunState,
): Promise<{ success: boolean; error?: string }> {
  const io = getIo();
  // 1. Instant delta for current-bundle windows.
  io?.emit('live:run', { serviceId, state });
  try {
    const { planId } = await readCurrentPlanMeta();
    await persistRunState(planId || 'static', serviceId, state);
    // 2. Full-plan push for older-bundle windows + backstop.
    try {
      io?.emit('live:update', await assembleLivePlan());
    } catch { /* assemble failed (e.g. PCO hiccup) — delta already delivered */ }
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}
