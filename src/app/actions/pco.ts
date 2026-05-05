'use server';

import { syncPCOToDataPool } from '@/lib/pco';
import { revalidatePath } from 'next/cache';

export async function syncAction(): Promise<{ success: boolean; error?: string }> {
  try {
    await syncPCOToDataPool();
    revalidatePath('/micboard', 'page');
    revalidatePath('/monitor1', 'page');
    revalidatePath('/monitor2', 'page');
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Unknown error' };
  }
}
