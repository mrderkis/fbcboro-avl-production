'use server';

import { syncPCOToDataPool } from '@/lib/pco';
import { getIo } from '@/lib/io-singleton';
import { runManualPco } from '@/lib/pcoBlackout';
import { revalidatePath } from 'next/cache';

export async function syncAction(): Promise<{ success: boolean; error?: string }> {
  try {
    // Manual sync bypasses the Sunday quiet window — the operator asked for it.
    const data = await runManualPco(() => syncPCOToDataPool());
    // Live-update connected monitor clients so song leaders refresh without
    // a full page reload (also fired from the periodic background sync).
    getIo()?.emit('pco:sync', { songAssignments: data.songAssignments ?? [] });
    revalidatePath('/micboard', 'page');
    revalidatePath('/monitor1', 'page');
    revalidatePath('/monitor2', 'page');
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Unknown error' };
  }
}
