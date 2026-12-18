/**
 * PCO accept / decline status for the console-names page.
 *
 * Which console rows belong to which PCO position, and whether that person has
 * accepted (C), not answered (U) or declined (D). Everything comes off disk —
 * no PCO calls:
 *   - data-pool.json        accepted + unanswered people (the roster sync asks
 *                           PCO for not-declined members only)
 *   - matrix-snapshot.json  the same plan's declines (kept fresh by the Matrix)
 *
 * Keys: "dm7:49", "ql5In:ST IN 1", "ql5Out:MIX 3". Rows that follow another
 * row (QL5 vocals, vocal IEMs, receivers) take the status of what they follow;
 * the page does that, since links can be edited there.
 */

import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool, DataPoolMember } from '../pco';
import { DATA_POOL_PATH } from '../dataPoolFile';
import {
  BAND_ROLE_PATTERNS, computeWorshipCenterNames, findBandMember, type BandRole,
} from '../googleSheetSync';
import type { PcoStatus, StatusMap } from './model';

const SNAPSHOT_PATH = path.join(process.cwd(), 'src', 'data', 'matrix-snapshot.json');

const VOCAL_MICS = 12;
/** RFn sings on DM7 channel 48 + n. */
const vocalCh = (n: number) => 48 + n;

/**
 * Console rows played by one band position. QL5 inputs are its console-channel
 * ids ("17", "ST IN 1"). Drum-kit inputs (DM7 1–24) are left out on purpose —
 * two dozen rows for one person is noise; the drummer's IEM mix carries it.
 */
const ROLE_SLOTS: Record<BandRole, { dm7: number[]; ql5In: string[]; ql5Out: string[] }> = {
  drums:    { dm7: [],           ql5In: [],          ql5Out: ['MIX 1', 'MIX 2'] },
  bass:     { dm7: [25, 26, 27], ql5In: ['17'],      ql5Out: ['MIX 3'] },
  eg1:      { dm7: [28, 29],     ql5In: ['ST IN 1'], ql5Out: ['MIX 4'] },
  eg2:      { dm7: [30, 31],     ql5In: ['ST IN 2'], ql5Out: ['MIX 5', 'MIX 6'] },
  acoustic: { dm7: [33],         ql5In: ['21'],      ql5Out: ['MIX 7'] },
  nord:     { dm7: [37, 38],     ql5In: ['ST IN 3'], ql5Out: ['MIX 8'] },
  keys:     { dm7: [39, 40],     ql5In: ['ST IN 4'], ql5Out: ['MIX 9'] },
};

export interface Person { name: string; position: string; status: string }

async function readDeclined(planId: string): Promise<Person[]> {
  try {
    const snap = JSON.parse(await readFile(SNAPSHOT_PATH, 'utf-8')) as {
      plans?: { id: string; declined?: Person[] }[];
    };
    return snap.plans?.find((p) => String(p.id) === String(planId))?.declined ?? [];
  } catch {
    return [];
  }
}

const asStatus = (s: string | undefined): PcoStatus | null =>
  s === 'C' || s === 'U' || s === 'D' ? s : null;

export async function buildPcoStatus(): Promise<StatusMap> {
  let pool: DataPool;
  try {
    pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as DataPool;
  } catch {
    return {};
  }
  return statusFromPool(pool, await readDeclined(pool.planId));
}

/** Status map for any week's roster — this week's pool or an upcoming plan's. */
export function statusFromPool(pool: DataPool, declined: Person[]): StatusMap {
  const names = computeWorshipCenterNames(pool);
  const pcoName = new Map<string, string>([
    ...names.dm7.map((c) => [`dm7:${c.ch}`, c.name] as const),
    ...names.ql5In.map((c) => [`ql5In:${c.id}`, c.name] as const),
    ...names.ql5Out.map((c) => [`ql5Out:${c.id}`, c.name] as const),
  ]);

  const out: StatusMap = {};
  const mark = (key: string, p: Person | DataPoolMember) => {
    const status = asStatus(p.status);
    if (!status) return;
    // A slot PCO leaves empty (declined, nobody else) carries a placeholder
    // like "RF2", not the '' PCO computes — so don't hold it to a name.
    out[key] = { status, person: p.name, position: p.position, pcoName: pcoName.get(key) || undefined };
  };

  // ── Vocals RF1–RF12 → DM7 49–60 ──
  const singers = [...pool.vocalists, ...pool.band];
  for (let n = 1; n <= VOCAL_MICS; n++) {
    const rf = new RegExp(`^RF\\s*${n}\\b`, 'i');
    const who = singers.find((m) => m.micAssignment && rf.test(m.micAssignment))
      ?? declined.find((d) => rf.test(d.position.trim()));
    if (who) mark(`dm7:${vocalCh(n)}`, who);
  }

  // ── Band positions → their inputs and IEM mixes ──
  for (const role of Object.keys(ROLE_SLOTS) as BandRole[]) {
    const who = findBandMember(pool.band, role)
      ?? declined.find((d) => BAND_ROLE_PATTERNS[role].test(d.position.trim()));
    if (!who) continue;
    const slots = ROLE_SLOTS[role];
    for (const ch of slots.dm7) mark(`dm7:${ch}`, who);
    for (const id of slots.ql5In) mark(`ql5In:${id}`, who);
    for (const id of slots.ql5Out) mark(`ql5Out:${id}`, who);
  }

  return out;
}
