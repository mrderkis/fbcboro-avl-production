'use server';

import { listSummary } from '@/lib/consoleNames/model';
import type {
  ConsoleNamesDoc, ConsoleNamesSettings, SavedList, SavedListSummary, StatusMap, UpcomingEvent,
} from '@/lib/consoleNames/model';
import {
  readConsoleNames, readSavedList, readSavedLists, setEventHidden, updateConsoleNames,
} from '@/lib/consoleNames/store';
import {
  copySavedListToLive, createSavedList, deleteSavedList, fillFromPco, fillSavedListFromPco, importSheetIntoStore,
  pushNow, saveSavedList, tablesToPush,
} from '@/lib/consoleNames/service';
import { statusFromPool } from '@/lib/consoleNames/pcoStatus';
import { poolForEvent, readUpcomingEvents, type UpcomingInfo } from '@/lib/consoleNames/upcoming';
import { pushConsoleNames, type TargetId, type TargetReport } from '@/lib/consoleNames/push';
import { importFromSheet } from '@/lib/consoleNames/sheetImport';

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function importConsoleNamesFromSheet(): Promise<Result<ConsoleNamesDoc>> {
  return wrap(importSheetIntoStore);
}

export async function fillConsoleNamesFromPco(): Promise<Result<ConsoleNamesDoc>> {
  return wrap(fillFromPco);
}

/** Save the matrix as edited on the page. Settings and history are kept from disk. */
export async function saveConsoleNames(edited: ConsoleNamesDoc): Promise<Result<ConsoleNamesDoc>> {
  return wrap(() => updateConsoleNames((cur) => {
    if (cur?.settings.primary === 'sheet') {
      throw new Error('The Google Sheet is the source of truth right now. Switch to Server to edit here.');
    }
    return {
      ...edited,
      settings: cur?.settings ?? edited.settings,
      lastImport: cur?.lastImport,
      lastPco: cur?.lastPco,
      lastPush: cur?.lastPush,
    };
  }));
}

export async function saveConsoleNamesSettings(settings: ConsoleNamesSettings): Promise<Result<ConsoleNamesDoc>> {
  return wrap(async () => {
    // Switching to Server: start from the sheet's latest so nothing is lost.
    const cur = await readConsoleNames();
    if (cur && cur.settings.primary === 'sheet' && settings.primary === 'server') {
      return updateConsoleNames(async (prev) => ({ ...(await importFromSheet(prev)), settings }));
    }
    return updateConsoleNames((prev) => {
      if (!prev) throw new Error('No console names yet. Import from the Google Sheet first.');
      return { ...prev, settings };
    }, false);
  });
}

/**
 * Read the consoles and receivers and list what a push would change. Writes
 * nothing. With `listId`, compares that saved list instead of This week's.
 */
export async function previewConsolePush(targets: TargetId[], listId?: string): Promise<Result<TargetReport[]>> {
  return wrap(async () => pushConsoleNames((await tablesToPush(listId)).tables, targets, false));
}

export async function pushConsoleNamesNow(
  targets: TargetId[],
  listId?: string,
): Promise<Result<{ doc: ConsoleNamesDoc; reports: TargetReport[]; list?: SavedList }>> {
  return wrap(() => pushNow(targets, 'manual', listId));
}

// ─── Saved lists for upcoming events (all off disk — no PCO calls) ───────────

export async function getUpcomingConsoleLists(): Promise<Result<{ upcoming: UpcomingInfo; lists: SavedListSummary[] }>> {
  return wrap(async () => {
    const [upcoming, lists] = await Promise.all([readUpcomingEvents(), readSavedLists()]);
    return { upcoming, lists: lists.map(listSummary) };
  });
}

/** PCO accepted / waiting / declined for an upcoming event, from its roster on disk. */
async function listStatus(list: SavedList): Promise<StatusMap> {
  const found = await poolForEvent(list.kind, list.planId);
  return found ? statusFromPool(found.pool, found.declined) : {};
}

export async function loadConsoleList(id: string): Promise<Result<{ list: SavedList; status: StatusMap }>> {
  return wrap(async () => {
    const list = await readSavedList(id);
    if (!list) throw new Error('That list no longer exists.');
    return { list, status: await listStatus(list) };
  });
}

/** Every saved list's names (no plan order) — for the side-by-side weeks view. Disk only. */
export async function loadAllConsoleLists(): Promise<Result<SavedList[]>> {
  return wrap(async () => (await readSavedLists()).map(({ planItems: _p, ...l }) => l)); // eslint-disable-line @typescript-eslint/no-unused-vars
}

export async function createConsoleList(
  event: UpcomingEvent, from: 'live' | string, fillPco: boolean,
): Promise<Result<{ list: SavedList; status: StatusMap }>> {
  return wrap(async () => {
    const list = await createSavedList(event, from, fillPco);
    return { list, status: await listStatus(list) };
  });
}

export async function saveConsoleList(list: SavedList): Promise<Result<SavedList>> {
  return wrap(() => saveSavedList(list));
}

export async function fillConsoleListFromPco(id: string): Promise<Result<{ list: SavedList; status: StatusMap }>> {
  return wrap(async () => {
    const list = await fillSavedListFromPco(id);
    return { list, status: await listStatus(list) };
  });
}

export async function deleteConsoleList(id: string): Promise<Result<null>> {
  return wrap(async () => { await deleteSavedList(id); return null; });
}

export async function copyConsoleListToLive(id: string): Promise<Result<ConsoleNamesDoc>> {
  return wrap(() => copySavedListToLive(id));
}

/** Hide an upcoming event the page doesn't need a list for (or show it again). */
export async function setConsoleEventHidden(key: string, hidden: boolean): Promise<Result<string[]>> {
  return wrap(() => setEventHidden(key, hidden));
}
