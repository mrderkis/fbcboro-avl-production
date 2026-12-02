'use server';

import { revalidatePath } from 'next/cache';
import { getIo } from '@/lib/io-singleton';
import { readDisplayConfig, writeDisplayConfig } from '@/lib/matrix-displays';
import {
  findDisplayBySlug,
  type DisplayConfig,
  type DisplaySettings,
} from '@/config/matrixDisplays';

// NOTE: no `export type { ... }` re-export here. A 'use server' module may only
// export async functions — the transform turns every export into a server-action
// reference and a type re-export survives long enough to break the build (tsc
// won't catch it). Import these types from '@/config/matrixDisplays' instead.

// Hand-written display routes. Live browsers update instantly via the socket
// broadcast below; this just keeps a soft navigation from serving stale props.
const AFFECTED_PATHS = ['/matrix/production', '/matrix/worship', '/matrix/broadcast'];

export async function getDisplaySettings(): Promise<DisplayConfig> {
  return readDisplayConfig();
}

/** Resolve a /matrix/<slug> URL to its display. Used by the [slug] route. */
export async function getDisplayBySlug(
  slug: string,
): Promise<{ key: string; display: DisplaySettings } | null> {
  return findDisplayBySlug(await readDisplayConfig(), slug);
}

/**
 * Persist the config and push it to every open display.
 *
 * Returns the normalized config that actually landed on disk so the Command
 * Center can snap its form to it (slugs cleaned, core displays restored).
 */
export async function saveDisplaySettings(
  config: DisplayConfig,
): Promise<{ success: boolean; config?: DisplayConfig; error?: string }> {
  try {
    const saved = await writeDisplayConfig(config);
    getIo()?.emit('matrix:displays-update', saved);
    for (const p of AFFECTED_PATHS) revalidatePath(p);
    revalidatePath('/matrix/[slug]', 'page');
    return { success: true, config: saved };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}
