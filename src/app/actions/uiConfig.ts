'use server';

import { revalidatePath } from 'next/cache';
import { getIo } from '@/lib/io-singleton';
import { readUiConfig, writeUiConfig, resetUiConfigSection } from '@/lib/uiConfig';
import type { UiConfig, UiConfigSection } from '@/config/uiDefaults';

// Pages that render config-driven UI and should re-render with fresh server props
// on next navigation. Live browsers update instantly via the socket broadcast below.
const AFFECTED_PATHS = [
  '/monitor1',
  '/monitor2',
  '/stage-plot',
  '/stage-plot-front',
  '/stage-plot-back',
  '/production-meeting',
  '/config',
];

/** Broadcast the full config so every open browser updates in real time. */
function broadcast(config: UiConfig): void {
  getIo()?.emit('config:update', config);
}

function revalidateAll(): void {
  for (const p of AFFECTED_PATHS) revalidatePath(p);
}

// ─── Load ────────────────────────────────────────────────────────────────────

export async function loadUiConfigAction(): Promise<UiConfig> {
  return readUiConfig();
}

// ─── Save full config ──────────────────────────────────────────────────────────

export async function saveUiConfigAction(
  config: UiConfig,
): Promise<{ success: boolean; error?: string }> {
  try {
    await writeUiConfig(config);
    broadcast(config);
    revalidateAll();
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}

// ─── Reset a section (or everything) to default ────────────────────────────────

export async function resetUiConfigAction(
  section: UiConfigSection | 'all',
): Promise<{ success: boolean; config?: UiConfig; error?: string }> {
  try {
    const config = await resetUiConfigSection(section);
    broadcast(config);
    revalidateAll();
    return { success: true, config };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Reset failed' };
  }
}
