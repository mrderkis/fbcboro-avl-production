'use server';

import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool, SongAssignment } from '@/lib/pco';

/**
 * Lightweight refresh source for the monitor + stage-plot displays.
 *
 * Reads ONLY the local data-pool.json (already written by the existing PCO sync
 * interval) — it makes NO external API call. The displays poll this every ~30s
 * so PCO-derived data (names, positions, mic assignments, hardware names, song
 * assignments) updates without a manual browser refresh. Live hardware state
 * (battery/signal/mute) keeps arriving over the socket as before.
 */

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

/** One card's PCO-derived assignment, keyed by rfKey in the returned map. */
export interface CardAssignment {
  name: string;
  position: string;
  nickname?: string;
  hardwareName: string;
}

export interface DisplayData {
  /** rfKey → assignment (only RFs that have an assignment appear). */
  assignments: Record<string, CardAssignment>;
  songAssignments: SongAssignment[];
  /** data-pool lastSynced ISO, for debugging/telemetry. */
  lastSynced: string;
}

export async function loadDisplayDataAction(): Promise<DisplayData> {
  type PoolShape = Partial<DataPool> & { hardwareNames?: Record<string, string> };
  let pool: PoolShape = {};
  try {
    pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as PoolShape;
  } catch { /* missing/malformed — return empties */ }

  const hwNames = pool.hardwareNames ?? {};
  const assignments: Record<string, CardAssignment> = {};
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    if (!m.micAssignment) continue;
    assignments[m.micAssignment] = {
      name: m.name,
      position: m.position,
      nickname: m.nickname,
      hardwareName: hwNames[m.micAssignment] ?? '',
    };
  }

  return {
    assignments,
    songAssignments: pool.songAssignments ?? [],
    lastSynced: pool.lastSynced ?? '',
  };
}
