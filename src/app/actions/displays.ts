'use server';

import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool, SongAssignment } from '@/lib/pco';
import { readReceiverRoles } from '@/lib/googleSheetSync';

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

// ─── Mic board data (PCO + Google Sheet receiver roster) ─────────────────────────

/** One mic's display info for the producer board / mic-check views. */
export interface MicAssignment {
  /** Two-letter initials to show (explicit from sheet, else first+last of name). */
  initials: string;
  /** Full name, when known. */
  name: string;
  position: string;
}

/** First + last initial of a full name (≤ 2 chars). */
function firstLastInitials(name: string): string {
  const parts = name.split(/[\s-]+/).filter(Boolean);
  if (parts.length === 0) return '';
  const a = parts[0]![0] ?? '';
  const b = parts.length > 1 ? (parts[parts.length - 1]![0] ?? '') : '';
  return (a + b).toUpperCase();
}

/**
 * rfKey → mic assignment for the producer board. Merges two on-disk/cached
 * sources (NO PCO call):
 *   1. data-pool.json — PCO-scheduled people (RF1–RF10 etc.); initials derived
 *      as first+last of the full name.
 *   2. Google Sheet DATA page (cols O–S, cached 60s) — the authoritative roster
 *      for receivers PCO doesn't assign (MC1–MC3, RF11/RF12, acoustic). The
 *      sheet's explicit initials (col S, used for MC roles) win; otherwise we
 *      derive first+last from the sheet's name. Sheet entries override PCO.
 */
export async function loadMicBoardDataAction(): Promise<Record<string, MicAssignment>> {
  type PoolShape = Partial<DataPool>;
  let pool: PoolShape = {};
  try {
    pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as PoolShape;
  } catch { /* ignore */ }

  const out: Record<string, MicAssignment> = {};

  // 1. PCO scheduled people.
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    if (!m.micAssignment) continue;
    out[m.micAssignment] = {
      initials: firstLastInitials(m.name),
      name: m.name,
      position: m.position,
    };
  }

  // 2. Google Sheet receiver roster — fills MC/AG/RF11-12 and overrides PCO.
  try {
    const roles = await readReceiverRoles();
    for (const [rfKey, role] of Object.entries(roles)) {
      if (!role.name && !role.initials) continue; // blank row → leave as NA
      out[rfKey] = {
        initials: role.initials || firstLastInitials(role.name),
        name: role.name,
        position: out[rfKey]?.position ?? '',
      };
    }
  } catch { /* sheet unavailable — PCO-only is fine */ }

  return out;
}
