/**
 * Console-names operations shared by the page's server actions and the hourly
 * job in server.ts.
 */

import { readFile } from 'fs/promises';
import { fetchPlanItems, type DataPool, type PcoPlanItem } from '../pco';
import { getIo } from '../io-singleton';
import { pushedListPlanItems, snapshotPlanItems } from '../displayPlan';
import { DATA_POOL_PATH } from '../dataPoolFile';
import { computeWorshipCenterNames } from '../googleSheetSync';
import { shouldSuppressPco } from '../pcoBlackout';
import {
  eventKey, isGeneric, pickTables, type ConsoleNamesDoc, type NameTables, type SavedList, type UpcomingEvent,
} from './model';
import { importFromSheet } from './sheetImport';
import {
  readConsoleNames, readSavedList, updateConsoleNames, updateSavedList, updateSavedLists,
} from './store';
import { ALL_TARGETS, describePush, pushConsoleNames, type TargetId, type TargetReport } from './push';
import { poolForEvent, refreshSpecialEvents } from './upcoming';

export async function importSheetIntoStore(): Promise<ConsoleNamesDoc> {
  return updateConsoleNames((prev) => importFromSheet(prev));
}

/**
 * Write a week's PCO names (vocals 49–60, electric guitars, band IEM mixes)
 * into the tables — the same cells and the same names the sheet sync writes,
 * except that a slot nobody is scheduled for gets its role as a placeholder
 * ("RF2", "EG1 L", "DRUMS") instead of going blank. See isPlaceholderName.
 * A QL5 cell that now follows a DM7 channel is left following it.
 */
export function applyPcoNames<T extends NameTables & { lastPco?: string }>(doc: T, pool: DataPool): T {
  const names = computeWorshipCenterNames(pool);
  for (const { ch, name } of names.dm7) {
    const row = doc.dm7In.find((r) => r.ch === ch);
    if (row) row.foh = name || (ch >= VOCAL_FIRST_CH ? `RF${ch - VOCAL_FIRST_CH + 1}` : '');
  }
  for (const { id, name } of names.ql5In) {
    const row = doc.ql5In.find((r) => r.id === id);
    if (row && row.follow == null) row.name = name;
  }
  for (const { id, name } of names.ql5Out) {
    const row = doc.ql5Out.find((r) => r.id === id);
    if (row && row.follow == null) row.name = name || row.position;
  }
  doc.lastPco = new Date().toISOString();
  return doc;
}

/** RF1 sings on DM7 channel 49. */
const VOCAL_FIRST_CH = 49;

async function loadPool(): Promise<DataPool> {
  return JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as DataPool;
}

export async function fillFromPco(): Promise<ConsoleNamesDoc> {
  const pool = await loadPool();
  return updateConsoleNames((doc) => {
    if (!doc) throw new Error('No console names yet. Import from the Google Sheet first.');
    return applyPcoNames(doc, pool);
  });
}

/**
 * Push to the hardware. In "sheet" mode the sheet is re-read first so the push
 * matches what Companion would have sent. With `listId`, push that saved list
 * instead of This week's names. The result is recorded on the doc (and on the
 * list).
 */
export async function pushNow(
  targets: TargetId[],
  by: 'manual' | 'hourly',
  listId?: string,
): Promise<{ doc: ConsoleNamesDoc; reports: TargetReport[]; list?: SavedList }> {
  const tables = await tablesToPush(listId);
  const reports = await pushConsoleNames(tables.tables, targets, true);
  const ok = reports.every((r) => r.reachable && !r.error && !r.failed?.length);
  // GENERIC (a funeral, etc.) has to stay on the consoles: auto-push would put
  // This week's names back at the top of the hour, so pushing it turns that off.
  const generic = !!tables.list && isGeneric(tables.list);
  const summary = {
    at: new Date().toISOString(), by, ok, list: tables.list?.title,
    text: describePush(reports, true) + (generic ? ' · auto-push turned off' : ''),
  };
  const saved = await updateConsoleNames((d) => {
    if (!d) throw new Error('No console names yet. Import from the Google Sheet first.');
    return { ...d, lastPush: summary, ...(generic ? { settings: { ...d.settings, autoPush: false } } : {}) };
  }, false);
  // A saved list brings its event's plan order to /monitor2. Fetched here, once
  // per push (a manual action), and kept with the list; if PCO is unreachable
  // or in its Sunday quiet window the order stored by an earlier push stays.
  let planItems: PcoPlanItem[] | undefined;
  if (tables.list && !generic) {
    try {
      const items = await fetchPlanItems(tables.list.planId);
      if (items.length > 0) planItems = items;
    } catch { /* keep the stored order */ }
  }
  const list = listId
    ? await updateSavedList(listId, (l) => ({ ...l, lastPush: summary, ...(planItems ? { planItems } : {}) }), false)
    : undefined;
  await announceDisplayPlan(saved);
  return { doc: saved, reports, list };
}

/** Tell /monitor2 which plan order to show now that different names are on the consoles. Disk only. */
async function announceDisplayPlan(doc: ConsoleNamesDoc): Promise<void> {
  try {
    let items = await pushedListPlanItems();
    if (!items && !doc.lastPush?.list) {
      const pool = await loadPool().catch(() => null);
      if (pool?.planId) items = await snapshotPlanItems(pool.planId);
    }
    if (items?.length) getIo()?.emit('plan:display', { planItems: items });
  } catch { /* the next PCO sync sends it anyway */ }
}

/** The names a compare or push uses: a saved list, or This week's (sheet re-read first). */
export async function tablesToPush(listId?: string): Promise<{ tables: NameTables; list?: SavedList }> {
  if (listId) {
    const list = await readSavedList(listId);
    if (!list) throw new Error('That list no longer exists.');
    return { tables: list, list };
  }
  let doc = await readConsoleNames();
  if (!doc) throw new Error('No console names yet. Import from the Google Sheet first.');
  if (doc.settings.primary === 'sheet') doc = await importSheetIntoStore();
  return { tables: doc };
}

// ─── Saved lists for upcoming events ──────────────────────────────────────────

const copyTables = (t: NameTables): NameTables => JSON.parse(JSON.stringify(pickTables(t))) as NameTables;

/** PCO names for an upcoming event, from its roster on disk. */
async function applyEventPco(list: SavedList): Promise<SavedList> {
  if (isGeneric(list)) throw new Error('GENERIC isn’t tied to a PCO plan, so there are no PCO names to fill.');
  const found = await poolForEvent(list.kind, list.planId);
  if (!found) {
    throw new Error(list.kind === 'special'
      ? 'This event’s PCO roster isn’t on the server yet — it’s fetched with the hourly update.'
      : 'That week is no longer in the Matrix snapshot, so its roster isn’t on this server.');
  }
  return applyPcoNames(list, found.pool);
}

/**
 * Start a saved list for an upcoming event, copying the names from This week
 * or from another saved list, optionally with that event's own PCO names.
 */
export async function createSavedList(
  event: UpcomingEvent,
  from: 'live' | string,
  fillPco: boolean,
): Promise<SavedList> {
  const base: NameTables | null = from === 'live' ? await readConsoleNames() : await readSavedList(from);
  if (!base) throw new Error(from === 'live' ? 'No console names yet. Import from the Google Sheet first.' : 'The list to copy from no longer exists.');
  const now = new Date().toISOString();
  let list: SavedList = {
    id: eventKey(event.kind, event.planId),
    kind: event.kind,
    planId: event.planId,
    title: event.title,
    date: event.date,
    createdAt: now,
    updatedAt: now,
    ...copyTables(base),
  };
  if (fillPco) list = await applyEventPco(list);
  await updateSavedLists((lists) => {
    if (lists.some((l) => l.id === list.id)) throw new Error('This event already has a list.');
    return [...lists, list];
  });
  return list;
}

export async function saveSavedList(edited: SavedList): Promise<SavedList> {
  return updateSavedList(edited.id, (cur) => ({ ...cur, ...copyTables(edited) }));
}

export async function fillSavedListFromPco(id: string): Promise<SavedList> {
  return updateSavedList(id, applyEventPco);
}

export async function deleteSavedList(id: string): Promise<void> {
  await updateSavedLists((lists) => lists.filter((l) => l.id !== id));
}

/** Make a saved list This week's names (server mode only — in sheet mode the sheet wins). */
export async function copySavedListToLive(id: string): Promise<ConsoleNamesDoc> {
  const list = await readSavedList(id);
  if (!list) throw new Error('That list no longer exists.');
  return updateConsoleNames((doc) => {
    if (!doc) throw new Error('No console names yet. Import from the Google Sheet first.');
    if (doc.settings.primary === 'sheet') {
      throw new Error('The Google Sheet is the source of truth right now. Switch to This Server first.');
    }
    return { ...doc, ...copyTables(list) };
  });
}

/**
 * Hourly, right after the Google Sheet sync (server.ts): bring the document up
 * to date from its source of truth, then push if auto-push is on.
 */
export async function hourlyConsoleNames(): Promise<string | null> {
  const parts: string[] = [];
  // Upcoming Special Events for the page's event list — the one PCO request
  // console names makes, once an hour.
  if (!shouldSuppressPco()) {
    try {
      parts.push(`${await refreshSpecialEvents()} special events`);
    } catch (err) {
      parts.push(`special events failed (${err instanceof Error ? err.message : err})`);
    }
  }
  const doc = await readConsoleNames();
  if (!doc) return parts.length ? parts.join('; ') : null;
  if (doc.settings.primary === 'sheet') {
    await importSheetIntoStore();
    parts.push('refreshed from sheet');
  } else if (doc.settings.autoPco) {
    await fillFromPco();
    parts.push('filled PCO names');
  }
  if (doc.settings.autoPush) {
    const { reports } = await pushNow(ALL_TARGETS, 'hourly');
    parts.push(describePush(reports, true));
  }
  return parts.length ? parts.join('; ') : null;
}
