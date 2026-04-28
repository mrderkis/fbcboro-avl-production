'use server';

import { receiverManager } from '@/lib/ssc';

export async function renameTransmitter(
  ip: string,
  ch: 1 | 2,
  name: string
): Promise<{ success: boolean; error?: string }> {
  try {
    receiverManager.renameTx(ip, ch, name);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Command failed' };
  }
}

export async function toggleMute(
  ip: string,
  ch: 1 | 2,
  currentMute: boolean | null
): Promise<{ success: boolean; error?: string }> {
  try {
    receiverManager.setMute(ip, ch, !currentMute);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Command failed' };
  }
}
