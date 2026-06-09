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

  const members = [...(pool.vocalists ?? []), ...(pool.band ?? [])];
  const out: Record<string, MicAssignment> = {};

  // 1. PCO scheduled people — initials = first+last of the FULL name. This is the
  //    source of truth for the vocalists (and anyone PCO assigns a mic to).
  for (const m of members) {
    if (!m.micAssignment) continue;
    out[m.micAssignment] = { initials: firstLastInitials(m.name), name: m.name, position: m.position };
  }

  // 2. Acoustic player: in PCO he has a position (e.g. "Acoustic") but usually no
  //    mic assignment, so map him onto ACOUSTIC from his position — still PCO-
  //    derived first+last initials, per the intent for the acoustic role.
  if (!out['ACOUSTIC']) {
    const aco = members.find(m => /acoustic/i.test(m.position));
    if (aco) out['ACOUSTIC'] = { initials: firstLastInitials(aco.name), name: aco.name, position: aco.position };
  }

  // 3. Google Sheet roster (cols O–S). Rule:
    //   - explicit initials (col S, used for MC roles) ALWAYS win;
    //   - otherwise only fill when PCO gave us nothing for that rfKey, deriving
    //     first+last from the sheet name. We NEVER let a sheet name downgrade a
    //     PCO full name (that was turning "Jeff Brazell"→"J"), and "NA" in the
    //     name column is treated as blank (was rendering "N").
  try {
    const roles = await readReceiverRoles();
    for (const [rfKey, role] of Object.entries(roles)) {
      const sheetName = role.name.trim().toUpperCase() === 'NA' ? '' : role.name.trim();
      if (role.initials) {
        out[rfKey] = {
          initials: role.initials.toUpperCase().slice(0, 2),
          name: sheetName || out[rfKey]?.name || '',
          position: out[rfKey]?.position ?? '',
        };
      } else if (!out[rfKey] && sheetName) {
        out[rfKey] = { initials: firstLastInitials(sheetName), name: sheetName, position: '' };
      }
      // else: PCO already has it (keep full-name initials) or row is blank (NA).
    }
  } catch { /* sheet unavailable — PCO-only is fine */ }

  return out;
}
