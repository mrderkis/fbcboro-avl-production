/**
 * Google Sheet mic-name sync.
 *
 * Port of the Apps Script `updateMicNamesForCorrectPlan`:
 *   - Reads the upcoming vocalist + band roster from data-pool.json
 *     (already kept warm by the 5-min PCO sync — no PCO calls here)
 *   - Pulls nicknames from the in-memory people cache (no PCO calls)
 *   - Reads cell NOTES on column B rows 34-45 of the "data" tab to map
 *     each row to its mic number (e.g., note "RF1 …" → mic 1)
 *   - For each member whose team_position_name starts with RFn, writes
 *     a formatted name (nickname or first-name, uppercased, max 8 chars)
 *     to the corresponding row in column B
 *   - Clears unassigned mic rows
 *   - Sets column D to "Off" (empty) or "Yellow" (filled)
 *   - Writes a sync timestamp to BC3
 *
 * All cell mutations go out in one batchUpdate call to the Sheets API.
 */

import { readFile } from 'fs/promises';
import path from 'path';
import { JWT } from 'google-auth-library';
import type { DataPool, DataPoolMember } from './pco';
import * as pcoSync from './pcoSyncService';

// ─── Config ───────────────────────────────────────────────────────────────────

const FIRST_ROW = 34;
const LAST_ROW = 45;
const NAME_COL = 'B';
const STATUS_COL = 'D';
const TIMESTAMP_CELL = 'BC3';
const MAX_NAME_LEN = 8;
const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];

// ─── Types ────────────────────────────────────────────────────────────────────

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

interface RowDataValue {
  note?: string;
}

interface SheetGridRow {
  values?: RowDataValue[];
}

interface SheetGridData {
  rowData?: SheetGridRow[];
}

interface SheetTab {
  data?: SheetGridData[];
}

interface SpreadsheetGetResponse {
  sheets?: SheetTab[];
}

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

async function sheetsApi<T>(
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

/** Read cell notes from column B rows 34-45 — used to discover the RF→row mapping. */
async function fetchNoteRowMap(
  spreadsheetId: string,
  tab: string,
): Promise<Map<number, number>> {
  const range = `${tab}!${NAME_COL}${FIRST_ROW}:${NAME_COL}${LAST_ROW}`;
  const resp = await sheetsApi<SpreadsheetGetResponse>(
    spreadsheetId,
    'GET',
    `?ranges=${encodeURIComponent(range)}&fields=${encodeURIComponent('sheets.data.rowData.values.note')}`,
  );
  const rowData = resp.sheets?.[0]?.data?.[0]?.rowData ?? [];
  const map = new Map<number, number>();
  for (let i = 0; i < rowData.length; i++) {
    const note = rowData[i]?.values?.[0]?.note ?? '';
    const match = /^RF\s*(\d{1,2})\b/i.exec(note);
    if (match) {
      const micNum = parseInt(match[1], 10);
      map.set(micNum, FIRST_ROW + i);
    }
  }
  return map;
}

// ─── Data loading ─────────────────────────────────────────────────────────────

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

async function loadDataPool(): Promise<DataPool> {
  const raw = await readFile(DATA_POOL_PATH, 'utf-8');
  return JSON.parse(raw) as DataPool;
}

// ─── Name formatting ──────────────────────────────────────────────────────────

/**
 * Mirror of the Apps Script's name choice:
 *   nameToUse = nickname || fullName.split(' ')[0]
 *   formatted = nameToUse.toUpperCase().slice(0, 8)
 *
 * The data-pool.json `nickname` may be undefined; we also fall back to the
 * pcoSyncService cache in case nicknames were updated since the last 5-min sync.
 */
function formatName(member: DataPoolMember): string {
  const cached = pcoSync.getPersonById(member.id);
  const nickname = (member.nickname ?? cached?.nickname ?? '').trim();
  const firstName = (member.name ?? '').split(' ')[0] ?? '';
  const chosen = nickname || firstName || 'UNKNOWN';
  return chosen.toUpperCase().slice(0, MAX_NAME_LEN);
}

// ─── Build the write payload ──────────────────────────────────────────────────

interface SyncResult {
  planTitle: string;
  planDate: string;
  rowsWritten: number;
  rowsCleared: number;
}

export async function syncRosterToSheet(): Promise<SyncResult> {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const tab = process.env.GOOGLE_SHEET_TAB || 'data';
  if (!spreadsheetId) throw new Error('GOOGLE_SHEET_ID not set');

  const pool = await loadDataPool();
  const micRowMap = await fetchNoteRowMap(spreadsheetId, tab);

  // Build full-range arrays (12 rows). Index 0 = row 34, …, index 11 = row 45.
  const ROW_COUNT = LAST_ROW - FIRST_ROW + 1;
  const nameValues: string[] = new Array(ROW_COUNT).fill('');
  const statusValues: string[] = new Array(ROW_COUNT).fill('Off');

  // Apps Script filtered to Vocalists + Band teams; data-pool.json is already
  // that subset (built by buildDataPool with VOCALIST_TEAM_ID + BAND_TEAM_ID).
  const allMembers: DataPoolMember[] = [...pool.vocalists, ...pool.band];

  let rowsWritten = 0;
  for (const member of allMembers) {
    if (!member.micAssignment) continue;
    const match = /^RF\s*(\d{1,2})\b/i.exec(member.micAssignment);
    if (!match) continue;
    const micNum = parseInt(match[1], 10);
    const row = micRowMap.get(micNum);
    if (!row) continue;

    const idx = row - FIRST_ROW;
    nameValues[idx] = formatName(member);
    statusValues[idx] = 'Yellow';
    rowsWritten++;
  }

  const rowsCleared = ROW_COUNT - rowsWritten;
  const timestamp = new Date().toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

  // One batch write — atomic from the caller's perspective.
  await sheetsApi<unknown>(
    spreadsheetId,
    'POST',
    `/values:batchUpdate`,
    {
      valueInputOption: 'USER_ENTERED',
      data: [
        {
          range: `${tab}!${NAME_COL}${FIRST_ROW}:${NAME_COL}${LAST_ROW}`,
          values: nameValues.map((v) => [v]),
        },
        {
          range: `${tab}!${STATUS_COL}${FIRST_ROW}:${STATUS_COL}${LAST_ROW}`,
          values: statusValues.map((v) => [v]),
        },
        {
          range: `${tab}!${TIMESTAMP_CELL}`,
          values: [[`Last synced: ${timestamp}`]],
        },
      ],
    },
  );

  return {
    planTitle: pool.planTitle,
    planDate: pool.planDate,
    rowsWritten,
    rowsCleared,
  };
}

// ─── Receiver roster READ (DATA page cols O–S) ──────────────────────────────────
// The DATA tab lists who is on each Sennheiser receiver:
//   O Receiver #   P Channel   Q Role (RF1–RF12, MC1–MC3, AG)   R Name   S Initials
// This is the authoritative source for positions PCO doesn't assign (MC1–MC3,
// RF11/RF12, acoustic). We read it (not just write) so the mic board can show
// their people. Cached 60s so many displays polling at 30s cause ≤1 real read/min.

export interface ReceiverRole {
  /** Normalized rfKey: RF1–RF12, MC1–MC3, or ACOUSTIC (AG → ACOUSTIC). */
  rfKey: string;
  /** Scheduled person's name (col R), if present. */
  name: string;
  /** Explicit initials (col S) — filled for MC roles; blank for vocals/acoustic. */
  initials: string;
}

interface ValuesGetResponse { values?: string[][] }

let rolesCache: { data: Record<string, ReceiverRole>; ts: number } | null = null;
const ROLES_TTL_MS = 60_000;

/** Map a DATA-page role label to our canonical rfKey, or null if unrecognized. */
function normalizeRole(raw: string): string | null {
  const r = raw.trim().toUpperCase();
  if (r === 'AG' || r === 'ACO' || r === 'ACOUSTIC' || r === 'ACOUSTIC GUITAR') return 'ACOUSTIC';
  if (/^RF\s*\d{1,2}$/.test(r)) return r.replace(/\s+/g, '');
  if (/^MC\s*\d$/.test(r))      return r.replace(/\s+/g, '');
  return null;
}

/**
 * Read the DATA page's receiver roster (cols O–S) → { rfKey → {name, initials} }.
 * Returns {} (or the last cached value) when the sheet is unavailable. No throw.
 */
export async function readReceiverRoles(): Promise<Record<string, ReceiverRole>> {
  if (rolesCache && Date.now() - rolesCache.ts < ROLES_TTL_MS) return rolesCache.data;

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const tab = process.env.GOOGLE_SHEET_TAB || 'data';
  if (!spreadsheetId) return rolesCache?.data ?? {};

  try {
    const resp = await sheetsApi<ValuesGetResponse>(
      spreadsheetId,
      'GET',
      `/values/${encodeURIComponent(`${tab}!O1:S40`)}`,
    );
    const out: Record<string, ReceiverRole> = {};
    for (const row of resp.values ?? []) {
      // O=row[0] receiver#, P=row[1] channel, Q=row[2] role, R=row[3] name, S=row[4] initials
      const rfKey = normalizeRole(row[2] ?? '');
      if (!rfKey) continue;
      out[rfKey] = { rfKey, name: (row[3] ?? '').trim(), initials: (row[4] ?? '').trim() };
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
