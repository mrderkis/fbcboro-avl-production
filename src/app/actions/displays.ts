'use server';

import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool, SongAssignment } from '@/lib/pco';
import { readReceiverRoles } from '@/lib/googleSheetSync';
import { applySheetRoster, isSheetNA, type RfAssignment } from '@/lib/sheetRoster';
import { findAcousticVocalistRf, resolveAcousticRf } from '@/app/mic-check/acousticSwap';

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
  /** PCO scheduling status: 'C' confirmed, 'U' unconfirmed, 'D' declined. */
  status?: string;
}

export interface DisplayData {
  /** rfKey → assignment (only RFs that have an assignment appear). */
  assignments: Record<string, CardAssignment>;
  /** rfKeys the RF_IEM sheet marks "NA" — nobody on them this week. */
  vacant: string[];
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
  const rfMap = new Map<string, RfAssignment>();
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    if (!m.micAssignment) continue;
    rfMap.set(m.micAssignment, { name: m.name, position: m.position, nickname: m.nickname, status: m.status });
  }
  // RF_IEM sheet overrides PCO: "NA" vacates a mic, sheet names fill empty ones.
  const vacant = await applySheetRoster(rfMap);

  const assignments: Record<string, CardAssignment> = {};
  for (const [rfKey, a] of rfMap) {
    assignments[rfKey] = { ...a, hardwareName: hwNames[rfKey] ?? '' };
  }

  return {
    assignments,
    vacant: [...vacant],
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
  const rfMap = new Map<string, RfAssignment>();

  // 1. PCO scheduled people (anyone PCO assigns a mic to).
  for (const m of members) {
    if (!m.micAssignment) continue;
    rfMap.set(m.micAssignment, { name: m.name, position: m.position, nickname: m.nickname });
  }

  // 2. Acoustic player: in PCO they have a position (e.g. "Acoustic") but usually
  //    no mic assignment, so map them onto ACOUSTIC from their position.
  if (!rfMap.has('ACOUSTIC')) {
    const aco = members.find(m => /acoustic/i.test(m.position));
    if (aco) rfMap.set('ACOUSTIC', { name: aco.name, position: aco.position, nickname: aco.nickname });
  }

  // 3. RF_IEM sheet overrides PCO — same rule as the monitor screens (see
  //    applySheetRoster): "NA" vacates, a different person replaces, the same
  //    person keeps PCO's full name (so "JEFF" doesn't turn into "J").
  await applySheetRoster(rfMap);

  const out: Record<string, MicAssignment> = {};
  for (const [rfKey, a] of rfMap) {
    out[rfKey] = { initials: firstLastInitials(a.name), name: a.name, position: a.position };
  }

  // 4. Explicit initials (col F, used for MC roles) always win.
  try {
    const roles = await readReceiverRoles();
    for (const [rfKey, role] of Object.entries(roles)) {
      const initials = role.initials.trim();
      if (!initials || isSheetNA(initials)) continue;
      out[rfKey] = {
        initials: initials.toUpperCase().slice(0, 2),
        name:     out[rfKey]?.name ?? '',
        position: out[rfKey]?.position ?? '',
      };
    }
  } catch { /* sheet unavailable — fine */ }

  return out;
}

/**
 * The RF key of the vocalist who is also on acoustic this week (null if none).
 *
 * Same source as loadMicBoardDataAction — the local data-pool.json only, no
 * external API call. Kept separate from the initials map because the pairing is
 * matched on PCO personId, which the display's rfKey→name map doesn't carry
 * (the Google Sheet can shorten a name to "HARLEY" on one row and leave PCO's
 * "Harley McCumber" on the other, which no name comparison survives).
 */
export async function loadAcousticPairingAction(): Promise<string | null> {
  try {
    const pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as Partial<DataPool>;
    const members = [...(pool.vocalists ?? []), ...(pool.band ?? [])];
    // Effective rfKey → name (PCO + RF_IEM sheet), same view the board renders.
    const rfMap = new Map<string, RfAssignment>();
    for (const m of members) {
      if (m.micAssignment) rfMap.set(m.micAssignment, { name: m.name, position: m.position, nickname: m.nickname });
    }
    await applySheetRoster(rfMap);
    return resolveAcousticRf(
      findAcousticVocalistRf(members),
      Object.fromEntries([...rfMap].map(([k, a]) => [k, a.name])),
    );
  } catch {
    return null;
  }
}
