'use server';

import { syncPCOToDataPool, fetchPlanItems } from '@/lib/pco';
import * as pcoSync from '@/lib/pcoSyncService';
import type { PcoPlanItem } from '@/lib/pco';
import { getIo } from '@/lib/io-singleton';
import { runManualPco } from '@/lib/pcoBlackout';
import { revalidatePath } from 'next/cache';

export async function syncAction(): Promise<{ success: boolean; error?: string }> {
  try {
    // Manual sync bypasses the Sunday quiet window — the operator asked for it.
    // Plan items are fetched in the same manual context so they bypass it too.
    const { data, planItems } = await runManualPco(async () => {
      const data = await syncPCOToDataPool();
      let planItems: PcoPlanItem[] = [];
      if (data.planId) {
        try {
          planItems = await fetchPlanItems(data.planId);
        } catch { /* panel just keeps its current items */ }
      }
      return { data, planItems };
    });
    // Live-update connected monitor clients so song leaders and plan order
    // refresh without a full page reload (also fired from the background sync).
    getIo()?.emit('pco:sync', { songAssignments: data.songAssignments ?? [], planItems });
    revalidatePath('/micboard', 'page');
    revalidatePath('/monitor1', 'page');
    revalidatePath('/monitor2', 'page');
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Unknown error' };
  }
}

/**
 * Re-read the people cache from PCO.
 *
 * Nicknames, names and avatars are served from people.json, which is seeded once
 * and then kept current by webhooks. If those aren't reaching this machine the
 * file just stops changing, and the first symptom is someone's new PCO nickname
 * never showing up on the mic board or in the Google Sheet. This is the button
 * that fixes that; it pages the People API, so it is deliberately manual.
 */
export async function refreshPeopleAction(): Promise<{
  success: boolean;
  count?: number;
  error?: string;
}> {
  try {
    const count = await pcoSync.refreshFromPco();
    return { success: true, count };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Refresh failed' };
  }
}
