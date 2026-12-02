/**
 * Keeps the last good roster when a PCO sync comes back empty.
 *
 * Pure — no `fs`, no network — so the rule can be exercised directly. The
 * filesystem side lives in pco.ts's writeDataPool, which is its only caller.
 *
 * Why this exists: PCO occasionally answers with a short or empty roster (a
 * partial page, a blip mid-pagination), and the write path used to take that at
 * face value. One bad response blanked the booth displays until the next sync,
 * and sometimes got committed that way — `voc=4` over a roster of 11, and
 * repeated `songs=0`, both appear in data-pool.json's git history.
 */

import type { DataPool, RetainableKey } from './pco';

/**
 * How long a section may be served from the last good sync before the pool is
 * allowed to go empty. A sync runs every 5 minutes, so this rides out a long
 * PCO outage while still letting a roster that was genuinely cleared correct
 * itself within the same day.
 */
export const RETENTION_MS = 6 * 60 * 60 * 1000; // 6 hours

const RETAINABLE_KEYS: RetainableKey[] = ['vocalists', 'band', 'songAssignments'];

/**
 * Merge a freshly fetched pool over the previous one, carrying sections forward
 * where the new data is empty and the old data was not.
 *
 * The rule: for the SAME plan, an empty section never overwrites a populated one
 * inside the retention window. Retained sections are stamped in `retained` with
 * when the data was actually fetched, so nothing passes stale data off as fresh.
 *
 * A section is NOT retained when:
 *   - the plan changed — a new plan legitimately starts with nobody scheduled;
 *   - the data is truthfully empty — songAssignments only retains on a known
 *     fetch failure, so a plan whose songs have no leaders assigned yet still
 *     reads as empty rather than showing last week's leaders;
 *   - the last good copy is older than RETENTION_MS.
 *
 * `now` is injectable so the window can be tested without waiting six hours.
 */
export function retainDataPool(
  next: DataPool,
  prev: DataPool | null,
  now: number = Date.now(),
): DataPool {
  const { songAssignmentsFailed, ...clean } = next;
  const merged: DataPool = { ...clean };
  delete merged.retained;

  // A different plan is a fresh start, not a wipe.
  if (!prev || prev.planId !== next.planId) return merged;

  const retained: Partial<Record<RetainableKey, string>> = {};

  for (const key of RETAINABLE_KEYS) {
    const incoming = next[key] ?? [];
    const previous = prev[key] ?? [];
    if (incoming.length > 0 || previous.length === 0) continue;

    // An empty song list is only suspect when the request that builds it blew
    // up; otherwise PCO really is telling us no leaders are assigned.
    if (key === 'songAssignments' && !songAssignmentsFailed) continue;

    // Age is measured from when the data was last genuinely fetched, not from
    // the last write, so repeated failures can't keep refreshing the clock.
    const fetchedAt = prev.retained?.[key] ?? prev.lastSynced;
    const age = now - new Date(fetchedAt).getTime();
    if (!Number.isFinite(age) || age > RETENTION_MS) continue;

    (merged[key] as unknown[]) = previous;
    retained[key] = fetchedAt;
  }

  if (Object.keys(retained).length) merged.retained = retained;
  return merged;
}
