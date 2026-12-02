/**
 * The one safe way to write src/data/data-pool.json.
 *
 * Two things write that file — the PCO sync (pco.ts) and the receiver manager
 * (ssc.ts, hardware names and low-battery warnings) — and each used to
 * read-modify-write it with a bare writeFile. When two of those overlapped, the
 * shorter document landed on top of the longer one and left its tail behind: a
 * stray "}" after the JSON, which every reader then rejected with "Unexpected
 * non-whitespace character after JSON".
 *
 * Writers now queue behind one lock, and each write goes to a temp file that is
 * renamed into place, so a reader only ever sees a complete document.
 */

import { rename, writeFile } from 'fs/promises';
import path from 'path';

export const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

declare global {
  var __DATA_POOL_LOCK__: Promise<unknown> | undefined;
}

/**
 * Run `fn` once every earlier caller has finished. Held on globalThis because
 * the custom server and Next's route handlers load separate copies of this
 * module inside the same process.
 */
export function withDataPoolLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = (globalThis.__DATA_POOL_LOCK__ ?? Promise.resolve()).then(fn, fn);
  globalThis.__DATA_POOL_LOCK__ = run.catch(() => undefined);
  return run;
}

/** Replace data-pool.json in one step. Call inside withDataPoolLock. */
export async function writeDataPoolFile(pool: unknown): Promise<void> {
  const tmp = `${DATA_POOL_PATH}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(pool, null, 2), 'utf-8');
  await rename(tmp, DATA_POOL_PATH);
}
