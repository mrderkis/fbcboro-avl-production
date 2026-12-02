'use server';

import { describeSync, runSync } from '@/lib/googleSheetSync';

export async function syncGoogleSheetAction(): Promise<{
  success: boolean;
  message?: string;
  error?: string;
}> {
  try {
    const r = await runSync();
    return {
      success: true,
      message: describeSync(r),
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Unknown error',
    };
  }
}
