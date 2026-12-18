/**
 * src/data/console-names.json — read, write, and update under one lock.
 *
 * Several things change this file (the matrix page, the hourly sync, a push
 * recording its result), so writes queue behind a lock held on globalThis (the
 * custom server and Next's handlers load separate copies of this module) and
 * land via temp-file + rename so a reader never sees half a document.
 */

import { readFile, rename, writeFile } from 'fs/promises';
import path from 'path';
import { DEFAULT_SETTINGS, type ConsoleNamesDoc, type SavedList } from './model';

export const CONSOLE_NAMES_PATH = path.join(process.cwd(), 'src', 'data', 'console-names.json');

declare global {
  var __CONSOLE_NAMES_LOCK__: Promise<unknown> | undefined;
}

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = (globalThis.__CONSOLE_NAMES_LOCK__ ?? Promise.resolve()).then(fn, fn);
  globalThis.__CONSOLE_NAMES_LOCK__ = run.catch(() => undefined);
  return run;
}

/** The saved document, or null if it has never been created (import from the sheet first). */
export async function readConsoleNames(): Promise<ConsoleNamesDoc | null> {
  try {
    const doc = JSON.parse(await readFile(CONSOLE_NAMES_PATH, 'utf-8')) as ConsoleNamesDoc;
    doc.settings = { ...DEFAULT_SETTINGS, ...doc.settings };
    return doc;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function writeJson(file: string, data: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await rename(tmp, file);
}

const writeDoc = (doc: ConsoleNamesDoc) => writeJson(CONSOLE_NAMES_PATH, doc);

/**
 * Read-modify-write under the lock. `fn` gets the current document (null if
 * none yet) and returns the one to save. updatedAt is stamped here.
 */
export function updateConsoleNames(
  fn: (doc: ConsoleNamesDoc | null) => ConsoleNamesDoc | Promise<ConsoleNamesDoc>,
  touch = true,
): Promise<ConsoleNamesDoc> {
  return withLock(async () => {
    const next = await fn(await readConsoleNames());
    if (touch) next.updatedAt = new Date().toISOString();
    await writeDoc(next);
    return next;
  });
}

// ─── Saved lists for upcoming events ──────────────────────────────────────────
// Their own file, so the main document stays small and every existing save
// path (which spreads the whole document) can't drop them. Same lock.

export const CONSOLE_LISTS_PATH = path.join(process.cwd(), 'src', 'data', 'console-names-lists.json');

interface ListsFile {
  version: 1;
  lists: SavedList[];
  /** Event keys marked "not needed" on the page (e.g. Handbells). */
  hidden?: string[];
}

async function readListsFile(): Promise<ListsFile> {
  try {
    const f = JSON.parse(await readFile(CONSOLE_LISTS_PATH, 'utf-8')) as ListsFile;
    return { version: 1, lists: f.lists ?? [], hidden: f.hidden ?? [] };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, lists: [], hidden: [] };
    throw err;
  }
}

export async function readSavedLists(): Promise<SavedList[]> {
  return (await readListsFile()).lists;
}

export async function readHiddenEvents(): Promise<string[]> {
  return (await readListsFile()).hidden ?? [];
}

export function setEventHidden(key: string, hidden: boolean): Promise<string[]> {
  return withLock(async () => {
    const f = await readListsFile();
    const set = new Set(f.hidden);
    if (hidden) set.add(key); else set.delete(key);
    f.hidden = [...set];
    await writeJson(CONSOLE_LISTS_PATH, f);
    return f.hidden;
  });
}

export async function readSavedList(id: string): Promise<SavedList | null> {
  return (await readSavedLists()).find((l) => l.id === id) ?? null;
}

/** Read-modify-write every saved list under the lock. Kept sorted by date. */
export function updateSavedLists(fn: (lists: SavedList[]) => SavedList[] | Promise<SavedList[]>): Promise<SavedList[]> {
  return withLock(async () => {
    const f = await readListsFile();
    const next = (await fn(f.lists)).sort((a, b) => a.date.localeCompare(b.date));
    await writeJson(CONSOLE_LISTS_PATH, { ...f, lists: next } satisfies ListsFile);
    return next;
  });
}

/** Change one saved list; throws if it doesn't exist. Stamps updatedAt when `touch`. */
export async function updateSavedList(
  id: string,
  fn: (list: SavedList) => SavedList | Promise<SavedList>,
  touch = true,
): Promise<SavedList> {
  let out: SavedList | undefined;
  await updateSavedLists(async (lists) => {
    const i = lists.findIndex((l) => l.id === id);
    if (i < 0) throw new Error('That list no longer exists.');
    out = await fn(lists[i]);
    if (touch) out.updatedAt = new Date().toISOString();
    lists[i] = out;
    return lists;
  });
  return out!;
}
