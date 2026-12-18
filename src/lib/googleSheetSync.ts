/**
 * Google Sheet mic-name sync.
 *
 * Started as a port of the Apps Script `updateMicNamesForCorrectPlan`:
 *   - Reads the upcoming vocalist + band roster from data-pool.json
 *     (already kept warm by the 5-min PCO sync — no PCO calls here)
 *   - Pulls nicknames from the in-memory people cache (no PCO calls)
 *   - For each member whose team_position_name starts with RFn, writes
 *     a formatted name (nickname or first-name, uppercased, max 8 chars)
 *     to that mic's DM7 vocal channel; unassigned mics are cleared
 *
 * Worship Center (DM7 FOH/AFV + QL5 monitors), from the same on-disk pool:
 *   - "DM7_Inputs" C50:C61: vocal channels 49–60 (RF1–RF12)
 *   - "DM7_Inputs" C29:C32 and "QL5_Inputs" C66:C67: electric guitars as
 *     initials + "-EG"
 *   - "QL5_Mixes" B2:B10: band IEM mixes from the Band roster
 * Everything else on the DM7/QL5 (vocal IEMs, RF roster, AFV names) follows
 * these cells by formula, and "foh-afv-mon" — the tab Companion reads — is
 * formulas over all of it. The old "data" tab is no longer written.
 *
 * "historic" is one CL5: College on channels 1–24, Additional Seating on
 * 25–72. Additional Seating's vocalists go to B40:B47. Channels 12–14
 * (B13:B15) and the TF3's MIX 1–3 (F2:F4) carry Additional Seating's first
 * three singers, switching to College's from Wednesday 10:00 through Thursday.
 * College channels 10–11 (B11:B12) are always KEYS.
 *
 * Each sheet is switched by a dropdown on the "SYNC_STATUSES" tab (row 3:
 * "Run Update" / "Standby"), and its last sync time is written to row 4.
 * The name is underscored, not spaced: Companion cannot address a tab whose
 * name contains a space. Override with GOOGLE_SHEET_SYNC_TAB if it moves again.
 *
 * All cell mutations go out in one batchUpdate call to the Sheets API.
 */

import { readFile } from 'fs/promises';
import path from 'path';
import { JWT } from 'google-auth-library';
import type { DataPool, DataPoolMember, RosterMember } from './pco';
import * as pcoSync from './pcoSyncService';
import { readConsoleNames, readSavedLists } from './consoleNames/store';
import { isPlaceholderName, resolveRxName } from './consoleNames/model';

// ─── Config ───────────────────────────────────────────────────────────────────

const MAX_NAME_LEN = 8;

// Worship Center tabs. Companion reads foh-afv-mon, which is nothing but
// formulas over these — so these are where names get written.
const DM7_TAB = 'DM7_Inputs';
const QL5_INPUTS_TAB = 'QL5_Inputs';
const QL5_MIXES_TAB = 'QL5_Mixes';
const RF_TAB = 'RF_IEM';

// "DM7_Inputs": sheet row = channel number + 1 (row 1 is the header). Column C
// is the FOH name; the AFV name, color, QL5 vocal inputs, vocal IEM mixes and
// RF roster all follow it by formula.
const DM7_NAME_COL = 'C';
// RFn sings on DM7 channel 48 + n: RF1 → ch 49 (row 50) … RF12 → ch 60 (row 61).
const DM7_VOCAL_FIRST_ROW = 50;
const VOCAL_MIC_COUNT = 12;

export type GuitarRole = 'eg1' | 'eg2';
const GUITAR_LABEL: Record<GuitarRole, string> = { eg1: 'EG1', eg2: 'EG2' };
// Electric guitars come in as stereo pairs on DM7 ch 28–31 …
const DM7_EG_ROWS = [
  { role: 'eg1', row: 29, side: 'L' },
  { role: 'eg1', row: 30, side: 'R' },
  { role: 'eg2', row: 31, side: 'L' },
  { role: 'eg2', row: 32, side: 'R' },
] as const;
// … and as one stereo channel each on the QL5 (ST IN 1 / ST IN 2).
const QL5_EG_COL = 'C';
const QL5_EG_ROWS = [
  { role: 'eg1', row: 66 },
  { role: 'eg2', row: 67 },
] as const;

// "QL5_Mixes" column B: the band's IEM mixes, named for whoever plays that
// instrument. Stereo mixes take two rows.
const QL5_MIX_COL = 'B';
const QL5_MIX_ROWS = [
  { role: 'drums',    row: 2 },
  { role: 'drums',    row: 3 },
  { role: 'bass',     row: 4 },
  { role: 'eg1',      row: 5 },
  { role: 'eg2',      row: 6 },
  { role: 'eg2',      row: 7 },
  { role: 'acoustic', row: 8 },
  { role: 'nord',     row: 9 },
  { role: 'keys',     row: 10 },
] as const;

// "historic" tab: one CL5, channel n on row n + 1. Channels 1–24 are College
// and 25–72 Additional Seating; each block has its own run of vocal channels.
// Ch 12–14 are shared: Additional Seating's singers most of the week, College's
// from Wednesday 10:00 (see isCollegeWindow). The TF3's MIX 1–3 (F2:F4) are
// those same three singers' IEMs.
const HISTORIC_COLLEGE_KEYS_RANGE = 'B11:B12'; // ch 10–11
const HISTORIC_SHARED_VOX_RANGE = { range: 'B13:B15', rows: 3 }; // ch 12–14
const HISTORIC_VOX_MIX_RANGE = 'F2:F4'; // TF3 MIX 1–3
const HISTORIC_SEATING_RANGE = { range: 'B40:B47', rows: 8 }; // ch 39–46

// Sync tab: row 3 holds each sheet's on/off dropdown, row 4 its last-sync time.
// Column D (PFH) has nothing auto-updated yet, so it is not read or stamped.
type SyncTarget = 'worshipCenter' | 'historic';
/**
 * Underscored, not spaced — Companion cannot address a tab name containing a
 * space, so the tab was renamed. GOOGLE_SHEET_SYNC_TAB overrides it.
 */
const DEFAULT_SYNC_TAB = 'SYNC_STATUSES';
const SYNC_STATUS_RANGE = 'B3:C3';
const SYNC_ON = 'run update';
const SYNC_STAMP_CELLS: Record<SyncTarget, string> = { worshipCenter: 'B4', historic: 'C4' };
const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];

// ─── Types ────────────────────────────────────────────────────────────────────

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

interface ValuesGetResponse { values?: string[][] }

// ─── Auth ─────────────────────────────────────────────────────────────────────

let cachedClient: JWT | null = null;

async function getAuthClient(): Promise<JWT> {
  if (cachedClient) return cachedClient;
  const credPath = process.env.GOOGLE_SERVICE_ACCOUNT_PATH;
  if (!credPath) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_PATH not set');
  }
  const absPath = path.isAbsolute(credPath)
    ? credPath
    : path.join(process.cwd(), credPath);
  const raw = await readFile(absPath, 'utf-8');
  const key = JSON.parse(raw) as ServiceAccountKey;
  cachedClient = new JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: SCOPES,
  });
  return cachedClient;
}

async function getAccessToken(): Promise<string> {
  const client = await getAuthClient();
  const res = await client.getAccessToken();
  if (!res?.token) throw new Error('failed to mint Google access token');
  return res.token;
}

// ─── Sheet I/O helpers ────────────────────────────────────────────────────────

export async function sheetsApi<T>(
  spreadsheetId: string,
  method: 'GET' | 'POST',
  pathSuffix: string,
  body?: unknown,
): Promise<T> {
  const token = await getAccessToken();
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}${pathSuffix}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Sheets API ${method} ${pathSuffix} → ${res.status}: ${text}`);
  }
  return (await res.json()) as T;
}

// ─── Data loading ─────────────────────────────────────────────────────────────

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

async function loadDataPool(): Promise<DataPool> {
  const raw = await readFile(DATA_POOL_PATH, 'utf-8');
  return JSON.parse(raw) as DataPool;
}

// ─── Name formatting ──────────────────────────────────────────────────────────

type Named = Pick<DataPoolMember, 'personId' | 'name' | 'nickname'>;

/**
 * Mirror of the Apps Script's name choice:
 *   nameToUse = nickname || fullName.split(' ')[0]
 *   formatted = nameToUse.toUpperCase().slice(0, 8)
 *
 * The data-pool.json `nickname` may be undefined; we also fall back to the
 * pcoSyncService cache in case nicknames were updated since the last 5-min sync.
 *
 * That fallback must be keyed on `personId`. A DataPoolMember's `id` is its PCO
 * TeamMember id, so looking the cache up with it never matched and the fallback
 * silently did nothing. Older pool files predate `personId`; those still fall
 * back to the first name, which is what they did before.
 */
function formatName(member: Named): string {
  const cached = pcoSync.getPersonById(member.personId);
  const nickname = (member.nickname ?? cached?.nickname ?? '').trim();
  const firstName = (member.name ?? '').split(' ')[0] ?? '';
  const chosen = nickname || firstName || 'UNKNOWN';
  return chosen.toUpperCase().slice(0, MAX_NAME_LEN);
}

/**
 * First + last initial of the person's real name — "Harley McCumber" → "HM".
 * Parentheticals are dropped so "Emily (the Younger) Hight" is "EH", not "EY".
 */
function formatInitials(member: Named): string {
  const cached = pcoSync.getPersonById(member.personId);
  const full = cached?.firstName && cached?.lastName
    ? `${cached.firstName} ${cached.lastName}`
    : (member.name ?? '');
  const parts = full.replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  const first = parts[0][0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1][0] ?? '') : '';
  return (first + last).toUpperCase();
}

// ─── Band + extra-room rosters ────────────────────────────────────────────────

export type BandRole = 'keys' | 'nord' | 'bass' | 'acoustic' | 'eg1' | 'eg2' | 'drums';

/** PCO Band position name → role. Whoever plays "Piano" is on the Nord. */
export const BAND_ROLE_PATTERNS: Record<BandRole, RegExp> = {
  keys:     /^keys?\b/i,
  nord:     /^(nord|piano)\b/i,
  bass:     /^bass\b/i,
  acoustic: /^(acoustic|ag)\b/i,
  eg1:      /^(eg|electric(\s+guitar)?)\s*1\b/i,
  eg2:      /^(eg|electric(\s+guitar)?)\s*2\b/i,
  drums:    /^drums?\b/i,
};

export function findBandMember(band: DataPoolMember[], role: BandRole): DataPoolMember | undefined {
  return band.find((m) => BAND_ROLE_PATTERNS[role].test(m.position.trim()));
}

/**
 * The singers on an Additional Seating or College roster, in sheet order:
 * the Worship Leader first, then VOX positions by number. The leader is usually
 * also rostered on an instrument, so each person is listed once.
 */
function rosterVocalists(members: RosterMember[]): RosterMember[] {
  const rank = (m: RosterMember): number | null => {
    const pos = m.position.trim();
    if (/^worship\s+leader\b/i.test(pos)) return 0;
    const vox = /^vox\s*(\d*)/i.exec(pos);
    if (vox) return 1 + (vox[1] ? parseInt(vox[1], 10) : 0);
    return null;
  };

  const seen = new Set<string>();
  return members
    .map((m, i) => ({ m, i, r: rank(m) }))
    .filter((x): x is { m: RosterMember; i: number; r: number } => x.r !== null)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.m)
    .filter((m) => {
      const key = m.personId ?? m.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// ─── Worship Center names from PCO ────────────────────────────────────────────

export interface WorshipCenterNames {
  /** DM7 input channel → name: EG pairs (28–31) and vocals (49–60, '' = unassigned). */
  dm7: { ch: number; name: string }[];
  /** QL5 stereo inputs: "ST IN 1"/"ST IN 2" → electric guitar name. */
  ql5In: { id: string; name: string }[];
  /** QL5 band IEM mixes "MIX 1"… "MIX 9" → player name ('' = nobody). */
  ql5Out: { id: string; name: string }[];
}

/**
 * Every Worship Center name that comes from the PCO roster. Used by both the
 * Google Sheet sync and the server's console-names store, so the two always
 * agree. Reads only the on-disk pool and the people cache — no PCO calls.
 */
export function computeWorshipCenterNames(pool: DataPool): WorshipCenterNames {
  // Vocal channels, one per RF mic. Apps Script filtered to Vocalists + Band;
  // data-pool.json is already that subset.
  const vocalNames: string[] = new Array(VOCAL_MIC_COUNT).fill('');
  for (const member of [...pool.vocalists, ...pool.band] as DataPoolMember[]) {
    if (!member.micAssignment) continue;
    const match = /^RF\s*(\d{1,2})\b/i.exec(member.micAssignment);
    if (!match) continue;
    const micNum = parseInt(match[1], 10);
    if (micNum < 1 || micNum > VOCAL_MIC_COUNT) continue;
    vocalNames[micNum - 1] = formatName(member);
  }

  // Electric guitars: the player's initials ("WK-EG L" on the DM7, "WK-EG" on
  // the QL5), back to the position name when no one is scheduled.
  const guitarName = (role: GuitarRole): string => {
    const player = findBandMember(pool.band, role);
    return player ? `${formatInitials(player)}-EG` : GUITAR_LABEL[role];
  };

  return {
    dm7: [
      ...DM7_EG_ROWS.map(({ role, row, side }) => ({ ch: row - 1, name: `${guitarName(role)} ${side}` })),
      ...vocalNames.map((name, i) => ({ ch: DM7_VOCAL_FIRST_ROW - 1 + i, name })),
    ],
    // QL5_Inputs row 66 = ST IN 1, row 67 = ST IN 2.
    ql5In: QL5_EG_ROWS.map(({ role, row }) => ({ id: `ST IN ${row - 65}`, name: guitarName(role) })),
    // QL5_Mixes row r = MIX r-1.
    ql5Out: QL5_MIX_ROWS.map(({ role, row }) => {
      const player = findBandMember(pool.band, role);
      return { id: `MIX ${row - 1}`, name: player ? formatName(player) : '' };
    }),
  };
}

// ─── Sync toggles ─────────────────────────────────────────────────────────────

/** A1 range on a named tab, quoted so tab names with spaces work. */
export function a1(tab: string, range: string): string {
  return `'${tab.replace(/'/g, "''")}'!${range}`;
}

/** Tab names as they actually are, quoted so stray whitespace is visible. */
async function listTabTitles(spreadsheetId: string): Promise<string> {
  try {
    const meta = await sheetsApi<{ sheets?: { properties?: { title?: string } }[] }>(
      spreadsheetId,
      'GET',
      '?fields=sheets.properties.title',
    );
    const titles = (meta.sheets ?? [])
      .map((s) => s.properties?.title)
      .filter((t): t is string => !!t);
    return titles.length ? titles.map((t) => `"${t}"`).join(', ') : '(none returned)';
  } catch {
    return '(could not be listed)';
  }
}

/**
 * Which sheets are switched on, from the sync tab's status dropdowns. Only an
 * explicit "Run Update" counts — "Standby" or a blank cell leaves that sheet
 * alone, so a half-filled-in tab can never overwrite hand-entered names.
 */
async function fetchSyncToggles(
  spreadsheetId: string,
  syncTab: string,
): Promise<Record<SyncTarget, boolean>> {
  let resp: ValuesGetResponse;
  try {
    resp = await sheetsApi<ValuesGetResponse>(
      spreadsheetId,
      'GET',
      `/values/${encodeURIComponent(a1(syncTab, SYNC_STATUS_RANGE))}`,
    );
  } catch (err) {
    // Every sync starts here, so a renamed tab takes the whole thing down —
    // and Sheets answers a missing tab with a bare "Unable to parse range",
    // which reads like a bug in the range rather than a missing tab. Name the
    // tabs that do exist so the fix is obvious. Costs a request only on the
    // failure path.
    throw new Error(
      `${err instanceof Error ? err.message : String(err)}
` +
        `Could not read the sync tab "${syncTab}". ` +
        `Tabs in this spreadsheet: ${await listTabTitles(spreadsheetId)}. ` +
        `Set GOOGLE_SHEET_SYNC_TAB if the tab was renamed.`,
    );
  }
  const row = resp.values?.[0] ?? [];
  const on = (i: number): boolean => (row[i] ?? '').trim().toLowerCase() === SYNC_ON;
  return { worshipCenter: on(0), historic: on(1) };
}

// ─── Build the write payload ──────────────────────────────────────────────────

interface ValueRange {
  range: string;
  values: string[][];
}

export interface SyncResult {
  planTitle: string;
  planDate: string;
  rowsWritten: number;
  rowsCleared: number;
  /** Sheets updated this run, and sheets left alone because they're on Standby. */
  synced: string[];
  standby: string[];
}

export async function syncRosterToSheet(): Promise<SyncResult> {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const historicTab = process.env.GOOGLE_SHEET_HISTORIC_TAB || 'historic';
  const syncTab = process.env.GOOGLE_SHEET_SYNC_TAB || DEFAULT_SYNC_TAB;
  if (!spreadsheetId) throw new Error('GOOGLE_SHEET_ID not set');

  const pool = await loadDataPool();
  const toggles = await fetchSyncToggles(spreadsheetId, syncTab);

  const data: ValueRange[] = [];
  const synced: string[] = [];
  const standby: string[] = [];
  let rowsWritten = 0;
  let rowsCleared = 0;

  // Queue a column of names, counting filled vs. blank cells.
  const queue = (range: string, names: string[]): void => {
    data.push({ range, values: names.map((n) => [n]) });
    for (const n of names) {
      if (n) rowsWritten++;
      else rowsCleared++;
    }
  };

  const timestamp = `Last synced: ${new Date().toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })}`;

  // ── WORSHIP CENTER — DM7_Inputs, QL5_Inputs, QL5_Mixes ──
  if (toggles.worshipCenter) {
    const names = computeWorshipCenterNames(pool);

    // Vocal channels, one per RF mic. Unassigned mics are cleared; their color
    // (column E) turns Off by formula.
    const lastVocalRow = DM7_VOCAL_FIRST_ROW + VOCAL_MIC_COUNT - 1;
    queue(
      a1(DM7_TAB, `${DM7_NAME_COL}${DM7_VOCAL_FIRST_ROW}:${DM7_NAME_COL}${lastVocalRow}`),
      names.dm7.filter((c) => c.ch >= DM7_VOCAL_FIRST_ROW - 1).map((c) => c.name),
    );
    // Electric guitars on the DM7 (sheet row = channel + 1) and the QL5.
    for (const { ch, name } of names.dm7.filter((c) => c.ch < DM7_VOCAL_FIRST_ROW - 1)) {
      queue(a1(DM7_TAB, `${DM7_NAME_COL}${ch + 1}`), [name]);
    }
    for (const { id, name } of names.ql5In) {
      const row = QL5_EG_ROWS.find((r) => `ST IN ${r.row - 65}` === id)!.row;
      queue(a1(QL5_INPUTS_TAB, `${QL5_EG_COL}${row}`), [name]);
    }
    // Band IEM mixes: named for whoever is on that instrument.
    for (const { id, name } of names.ql5Out) {
      const row = parseInt(id.replace('MIX ', ''), 10) + 1;
      queue(a1(QL5_MIXES_TAB, `${QL5_MIX_COL}${row}`), [name]);
    }

    data.push({ range: a1(syncTab, SYNC_STAMP_CELLS.worshipCenter), values: [[timestamp]] });
    synced.push('Worship Center');
  } else {
    standby.push('Worship Center');
  }

  // ── HISTORIC ──
  if (toggles.historic) {
    // A pool written before these rosters were collected has neither key; leave
    // those cells alone rather than clearing them on missing data.
    const seatingVox = pool.additionalSeating
      ? rosterVocalists(pool.additionalSeating).map(formatName)
      : null;
    const collegeVox = pool.college
      ? rosterVocalists(pool.college.members).map(formatName)
      : null;

    if (seatingVox) {
      queue(
        a1(historicTab, HISTORIC_SEATING_RANGE.range),
        Array.from({ length: HISTORIC_SEATING_RANGE.rows }, (_, i) => seatingVox[i] ?? ''),
      );
    }
    if (pool.college) {
      queue(a1(historicTab, HISTORIC_COLLEGE_KEYS_RANGE), ['KEYS', 'KEYS']);
    }

    // Ch 12–14 and their IEM mixes follow whichever group is up next.
    const sharedVox = isCollegeWindow() ? collegeVox : seatingVox;
    if (sharedVox) {
      const names = Array.from({ length: HISTORIC_SHARED_VOX_RANGE.rows }, (_, i) => sharedVox[i] ?? '');
      queue(a1(historicTab, HISTORIC_SHARED_VOX_RANGE.range), names);
      // An empty slot's mix goes back to its generic label rather than blank.
      data.push({
        range: a1(historicTab, HISTORIC_VOX_MIX_RANGE),
        values: names.map((n, i) => [n || `VOX ${i + 1}`]),
      });
    }

    data.push({ range: a1(syncTab, SYNC_STAMP_CELLS.historic), values: [[timestamp]] });
    synced.push('Historic');
  } else {
    standby.push('Historic');
  }

  // One batch write — atomic from the caller's perspective.
  if (data.length > 0) {
    await sheetsApi<unknown>(
      spreadsheetId,
      'POST',
      `/values:batchUpdate`,
      { valueInputOption: 'USER_ENTERED', data },
    );
  }

  return {
    planTitle: pool.planTitle,
    planDate: pool.planDate,
    rowsWritten,
    rowsCleared,
    synced,
    standby,
  };
}

/** One-line summary of a sync, for the admin toast and the server log. */
export function describeSync(r: SyncResult): string {
  const parts: string[] = [];
  if (r.synced.length) {
    parts.push(`${r.synced.join(' + ')}: wrote ${r.rowsWritten} name(s), cleared ${r.rowsCleared}`);
  }
  if (r.standby.length) parts.push(`${r.standby.join(' + ')} on Standby — skipped`);
  return `${parts.join('. ')}.`;
}

// ─── Receiver roster READ ("RF_IEM" tab, cols A–F) ─────────────────────────────
// The "RF_IEM" tab lists who is on each Sennheiser receiver:
//   A Receiver #   B Channel   C Role (RF1–RF4, MC1–MC3, ACO…)   D DM7 ch   E Name   F Initials
// This is the authoritative source for positions PCO doesn't assign (MC1–MC3,
// RF11/RF12, acoustic). We read it (not just write) so the mic board can show
// their people. Cached 60s so many displays polling at 30s cause ≤1 real read/min.

export interface ReceiverRole {
  /** Normalized rfKey: RF1–RF12, MC1–MC3, or ACOUSTIC (AG → ACOUSTIC). */
  rfKey: string;
  /** Scheduled person's name (col E), if present. */
  name: string;
  /** Explicit initials (col F) — filled for MC roles; blank for vocals. */
  initials: string;
}

let rolesCache: { data: Record<string, ReceiverRole>; ts: number } | null = null;
const ROLES_TTL_MS = 60_000;

/**
 * The RF_IEM "USUAL" column names RF5–RF12 by their singing part, not RF#:
 * BGV-S/A/T/B are the 9:30/11:00 BGVs (RF5–RF8), 815-S/A/T/B the 8:15 BGVs
 * (RF9–RF12). Without this those rows were silently skipped, so the sheet's
 * names/NAs never reached RF5–RF12 and PCO's people showed instead.
 */
const PART_LABEL_TO_RF: Record<string, string> = {
  'BGV-S': 'RF5', 'BGV-A': 'RF6', 'BGV-T': 'RF7', 'BGV-B': 'RF8',
  '815-S': 'RF9', '815-A': 'RF10', '815-T': 'RF11', '815-B': 'RF12',
};

/** Map a DATA-page role label to our canonical rfKey, or null if unrecognized. */
function normalizeRole(raw: string): string | null {
  const r = raw.trim().toUpperCase();
  const part = PART_LABEL_TO_RF[r.replace(/\s+/g, '').replace(/^8:15/, '815')];
  if (part) return part;
  if (r === 'AG' || r === 'ACO' || r === 'ACOUSTIC' || r === 'ACOUSTIC GUITAR') return 'ACOUSTIC';
  if (/^RF\s*\d{1,2}$/.test(r)) return r.replace(/\s+/g, '');
  if (/^MC\s*\d$/.test(r))      return r.replace(/\s+/g, '');
  return null;
}

/**
 * Read the "RF_IEM" receiver roster (cols A–F) → { rfKey → {name, initials} }.
 * Returns {} (or the last cached value) when the sheet is unavailable. No throw.
 */
export async function readReceiverRoles(): Promise<Record<string, ReceiverRole>> {
  // When the production server owns the names (Console Names page set to
  // "Server"), the receiver roster comes from its file, not the sheet.
  try {
    const doc = await readConsoleNames();
    if (doc && doc.settings.primary === 'server') {
      // When a saved list (e.g. "Christmas Presentation") was the last thing
      // pushed, THAT is what's on the consoles and receivers — use its names,
      // not This week's. Matched on the push stamp both records share.
      const pushedAt = doc.lastPush?.list ? doc.lastPush.at : null;
      const tables = (pushedAt && (await readSavedLists()).find(l => l.lastPush?.at === pushedAt)) || doc;
      const out: Record<string, ReceiverRole> = {};
      for (const r of tables.rx) {
        const rfKey = normalizeRole(r.usual);
        // A placeholder ("RF2", "AG") means nobody is on that mic — "NA" to the mic board.
        const name = resolveRxName(tables, r);
        if (rfKey) out[rfKey] = { rfKey, name: isPlaceholderName(name) ? 'NA' : name, initials: r.initials };
      }
      return out;
    }
  } catch { /* unreadable file — fall back to the sheet */ }

  if (rolesCache && Date.now() - rolesCache.ts < ROLES_TTL_MS) return rolesCache.data;

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) return rolesCache?.data ?? {};

  try {
    const resp = await sheetsApi<ValuesGetResponse>(
      spreadsheetId,
      'GET',
      `/values/${encodeURIComponent(a1(RF_TAB, 'A1:F40'))}`,
    );
    const out: Record<string, ReceiverRole> = {};
    for (const row of resp.values ?? []) {
      // A=row[0] receiver#, B=row[1] channel, C=row[2] role, D=row[3] DM7 ch, E=row[4] name, F=row[5] initials
      const rfKey = normalizeRole(row[2] ?? '');
      if (!rfKey) continue;
      out[rfKey] = { rfKey, name: (row[4] ?? '').trim(), initials: (row[5] ?? '').trim() };
    }
    rolesCache = { data: out, ts: Date.now() };
    return out;
  } catch {
    return rolesCache?.data ?? {};
  }
}

// ─── Scheduled sync ───────────────────────────────────────────────────────────

/**
 * Window check — replaces the Apps Script's `getDay() === 0 ? skip : run`.
 *   Mon–Sat: 05:00 through 22:00 inclusive
 *   Sunday:  04:00 through 14:00 inclusive
 */
export function isWithinSyncWindow(now: Date = new Date()): boolean {
  const day = now.getDay();
  const hour = now.getHours();
  if (day === 0) return hour >= 4 && hour <= 14;
  return hour >= 5 && hour <= 22;
}

/**
 * Whether the historic room's shared vocal channels (12–14) belong to College:
 * Wednesday from 10:00 through Thursday. The rest of the week they're
 * Additional Seating's.
 */
export function isCollegeWindow(now: Date = new Date()): boolean {
  const day = now.getDay();
  return (day === 3 && now.getHours() >= 10) || day === 4;
}

// In-process lock so the cron and the admin button can't race each other.
let inFlight: Promise<SyncResult> | null = null;

export async function runScheduledSyncIfDue(now: Date = new Date()): Promise<SyncResult | null> {
  if (now.getMinutes() !== 0) return null;
  if (!isWithinSyncWindow(now)) return null;
  return runSync();
}

export async function runSync(): Promise<SyncResult> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      return await syncRosterToSheet();
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}
