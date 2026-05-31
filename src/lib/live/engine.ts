/**
 * Pure state-machine + drift engine for the Live feature.
 *
 * Every function here is PURE: no I/O, no Date.now() (the caller passes `nowMs`),
 * no mutation of inputs. Mutators return a brand-new `ActualStarts` map. This is
 * what makes the "waterfall recalculation" trivial — the UI just re-runs
 * `computeService` over the whole rundown after any change, and all expected /
 * projected / variance numbers fall out fresh.
 *
 * THE DRIFT MODEL
 * ───────────────
 *  expectedStart(i)  — the rigid baseline schedule. Anchored on the FIRST item
 *                      that has an actual start: that item's actual, plus the
 *                      cumulative allotted seconds between it and item i. (This
 *                      is the spec's "first item actual + cumulative allotted",
 *                      generalised so a jump-cut past item 0 still anchors.)
 *                      Before any cue is taken it anchors on the run's scheduled
 *                      clock start, if provided.
 *  projectedStart(i) — the live projection for not-yet-run cues, rolled forward
 *                      from the LATEST actual start using allotted durations.
 *  variance(i)       — actualStart(i) − expectedStart(i), in seconds (late = +).
 *
 * Editing any past timestamp changes the inputs, so a single recompute shifts
 * every downstream projected start automatically — the required waterfall.
 */

import type {
  ActualStarts,
  ComputedRow,
  ComputeOptions,
  ItemStatus,
  PlanItem,
  RunTiming,
  ServiceComputation,
  ShowSelection,
} from './types';

const MS = 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Decide which service the SHOW view should display, hands-free:
 *  - the earliest service that hasn't ended → 'live' if it's started, else 'pre'
 *    (count down to its scheduled start);
 *  - if every service has ended (end of the day) → 'next-week': count down to the
 *    first service one week out (a placeholder until next week's plan syncs).
 * Pure + time-independent: the countdown target is a timestamp the view ticks
 * against, so this only changes when run DATA changes (a start or an end).
 */
export function pickShowRun(runs: readonly RunTiming[]): ShowSelection | null {
  if (runs.length === 0) return null;
  const ordered = [...runs].sort(
    (a, b) => (a.scheduledStartMs ?? Infinity) - (b.scheduledStartMs ?? Infinity),
  );
  const firstNonEnded = ordered.find(r => r.endedAtMs === null);
  if (firstNonEnded) {
    return {
      runId: firstNonEnded.id,
      phase: firstNonEnded.started ? 'live' : 'pre',
      countdownToMs: firstNonEnded.started ? null : firstNonEnded.scheduledStartMs,
    };
  }
  const first = ordered[0]!;
  return {
    runId: first.id,
    phase: 'next-week',
    countdownToMs: first.scheduledStartMs !== null ? first.scheduledStartMs + WEEK_MS : null,
  };
}

/** Parse an ISO timestamp to epoch ms, or null if absent/invalid. */
export function parseIso(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Whether an item participates in cueing. PCO section headers ("Congregational
 * Prayer Time", "Choir Song", etc.) are shown in the rundown but never cued,
 * counted, or surfaced as "Up Next" — so Next/Back and the show view skip them.
 */
export function isCueable(item: PlanItem): boolean {
  return item.itemType !== 'header';
}

/** True if an item can be advanced to: cueable AND not explicitly skipped. */
function isAdvanceable(item: PlanItem, skipped: ReadonlySet<string>): boolean {
  return isCueable(item) && !skipped.has(item.id);
}

/**
 * First advanceable index strictly after `fromIndex` (use -1 to scan from start),
 * or -1. Skips section headers and any explicitly-skipped items.
 */
export function nextCueableIndex(
  planData: readonly PlanItem[],
  fromIndex: number,
  skippedIds: readonly string[] = [],
): number {
  const skip = new Set(skippedIds);
  for (let i = Math.max(-1, fromIndex) + 1; i < planData.length; i++) {
    if (isAdvanceable(planData[i]!, skip)) return i;
  }
  return -1;
}

/** First advanceable index strictly before `fromIndex`, or -1. */
export function prevCueableIndex(
  planData: readonly PlanItem[],
  fromIndex: number,
  skippedIds: readonly string[] = [],
): number {
  const skip = new Set(skippedIds);
  for (let i = Math.min(fromIndex, planData.length) - 1; i >= 0; i--) {
    if (isAdvanceable(planData[i]!, skip)) return i;
  }
  return -1;
}

/** Cumulative allotted seconds BEFORE index `i` (sum of items [0 .. i-1]). */
export function cumulativeAllottedBefore(planData: readonly PlanItem[], i: number): number {
  let total = 0;
  const end = Math.min(i, planData.length);
  for (let k = 0; k < end; k++) total += planData[k]?.allottedSecs ?? 0;
  return total;
}

/**
 * Index of the "current" (active) item = the one with the latest actual start.
 * Returns -1 when nothing has started. Ties resolve to the later plan index.
 */
export function findCurrentIndex(
  planData: readonly PlanItem[],
  actualStarts: ActualStarts,
): number {
  let bestIdx = -1;
  let bestMs = Number.NEGATIVE_INFINITY;
  planData.forEach((item, i) => {
    const ms = parseIso(actualStarts[item.id]);
    if (ms !== null && ms >= bestMs) {
      bestMs = ms;
      bestIdx = i;
    }
  });
  return bestIdx;
}

// ─── State mutators (pure — return a new ActualStarts) ──────────────────────────

/**
 * NEXT — stamp the next CUEABLE item after the current one with `nowMs`,
 * skipping any section headers in between. No-op when there's no cueable item
 * left to advance to.
 */
export function nextCue(
  actualStarts: ActualStarts,
  planData: readonly PlanItem[],
  nowMs: number,
  skippedIds: readonly string[] = [],
): ActualStarts {
  const ni = nextCueableIndex(planData, findCurrentIndex(planData, actualStarts), skippedIds);
  const target = ni >= 0 ? planData[ni] : undefined;
  if (!target) return actualStarts;
  return { ...actualStarts, [target.id]: new Date(nowMs).toISOString() };
}

/**
 * BACK — delete the current item's timestamp, moving the active state backward.
 * No-op when nothing has started.
 */
export function backCue(
  actualStarts: ActualStarts,
  planData: readonly PlanItem[],
): ActualStarts {
  const cur = findCurrentIndex(planData, actualStarts);
  const target = cur >= 0 ? planData[cur] : undefined;
  if (!target) return actualStarts;
  const next = { ...actualStarts };
  delete next[target.id];
  return next;
}

/**
 * JUMP CUT — stamp a specific item with `nowMs` regardless of order. That item
 * becomes current; any skipped items in between are left blank. Callers should
 * only pass cueable item ids (headers are not offered a jump target in the UI).
 */
export function jumpCut(
  actualStarts: ActualStarts,
  itemId: string,
  nowMs: number,
): ActualStarts {
  return { ...actualStarts, [itemId]: new Date(nowMs).toISOString() };
}

/** RETROFIT EDIT — set an item's actual start to an absolute ISO timestamp. */
export function setActualStart(
  actualStarts: ActualStarts,
  itemId: string,
  iso: string,
): ActualStarts {
  return { ...actualStarts, [itemId]: iso };
}

/**
 * RETROFIT EDIT — shift an item's existing timestamp by `deltaSecs` (e.g. −15
 * when "Next" was hit late). No-op if the item hasn't started.
 */
export function nudgeActualStart(
  actualStarts: ActualStarts,
  itemId: string,
  deltaSecs: number,
): ActualStarts {
  const ms = parseIso(actualStarts[itemId]);
  if (ms === null) return actualStarts;
  return { ...actualStarts, [itemId]: new Date(ms + deltaSecs * MS).toISOString() };
}

/** Remove an item's timestamp entirely (un-cue it). */
export function clearActualStart(actualStarts: ActualStarts, itemId: string): ActualStarts {
  if (!(itemId in actualStarts)) return actualStarts;
  const next = { ...actualStarts };
  delete next[itemId];
  return next;
}

/** Clear an entire run (handy for testing / resetting before a service). */
export function resetRun(): ActualStarts {
  return {};
}

// ─── Skip + end mutators (pure) ──────────────────────────────────────────────────

/**
 * Toggle an item's SKIPPED flag. Skipped items render struck-through, are never
 * cued by Next, and drop out of the "X of N" count and the end projection. Also
 * clears any actual-start the item had (skipping un-cues it).
 */
export function toggleSkip(
  skippedIds: readonly string[],
  itemId: string,
): string[] {
  return skippedIds.includes(itemId)
    ? skippedIds.filter(id => id !== itemId)
    : [...skippedIds, itemId];
}

/** Whether hitting Next would END the service (no advanceable item remains). */
export function isLastCue(
  actualStarts: ActualStarts,
  planData: readonly PlanItem[],
  skippedIds: readonly string[] = [],
): boolean {
  const cur = findCurrentIndex(planData, actualStarts);
  return cur >= 0 && nextCueableIndex(planData, cur, skippedIds) < 0;
}

// ─── Dynamic drift calculation (pure) ───────────────────────────────────────────

/**
 * Derive the full live view of a run at instant `nowMs`. Re-run this after every
 * mutation; it recomputes expected/projected/variance for the whole rundown.
 */
export function computeService(
  planData: readonly PlanItem[],
  actualStarts: ActualStarts,
  opts: ComputeOptions,
): ServiceComputation {
  const { nowMs } = opts;
  const scheduledStartMs = opts.scheduledStartMs ?? null;
  const skip = new Set(opts.skippedIds ?? []);
  const endedAtMs = opts.endedAtMs ?? null;
  const ended = endedAtMs !== null;
  // When ended, the clock that "now" represents for live counters is frozen.
  const liveNowMs = endedAtMs ?? nowMs;

  const actuals: (number | null)[] = planData.map(item => parseIso(actualStarts[item.id]));
  const currentIndex = findCurrentIndex(planData, actualStarts);

  // Baseline anchor — the first item (in plan order) that has an actual start.
  let firstActualIndex = -1;
  let firstActualMs = 0;
  for (let i = 0; i < actuals.length; i++) {
    const a = actuals[i];
    if (a !== null && a !== undefined) {
      firstActualIndex = i;
      firstActualMs = a;
      break;
    }
  }

  // baselineRef = the implied expected start of item 0.
  let baselineRef: number | null = null;
  if (firstActualIndex >= 0) {
    baselineRef = firstActualMs - cumulativeAllottedBefore(planData, firstActualIndex) * MS;
  } else if (scheduledStartMs !== null) {
    baselineRef = scheduledStartMs;
  }

  // Projection anchor — roll the future forward from the latest actual start.
  let projRef: number | null = baselineRef;
  if (currentIndex >= 0) {
    const curMs = actuals[currentIndex];
    if (curMs !== null && curMs !== undefined) {
      projRef = curMs - cumulativeAllottedBefore(planData, currentIndex) * MS;
    }
  }

  const rows: ComputedRow[] = planData.map((item, i) => {
    const cum = cumulativeAllottedBefore(planData, i);
    const actualStartMs = actuals[i] ?? null;
    const expectedStartMs = baselineRef !== null ? baselineRef + cum * MS : null;
    const projectedStartMs = projRef !== null ? projRef + cum * MS : null;

    const varianceSecs =
      actualStartMs !== null && expectedStartMs !== null
        ? Math.round((actualStartMs - expectedStartMs) / MS)
        : null;

    const cueable = isCueable(item);
    const isSkipped = skip.has(item.id);

    const status: ItemStatus =
      !cueable
        ? 'header'
        : isSkipped
          ? 'skipped'
          : actualStartMs !== null
            ? i === currentIndex
              ? 'current'
              : 'done'
            : currentIndex >= 0 && i < currentIndex
              ? 'skipped'
              : 'upcoming';

    const elapsedSecs =
      i === currentIndex && actualStartMs !== null
        ? Math.max(0, Math.round((liveNowMs - actualStartMs) / MS))
        : null;

    // Actual run length: gap until the next STARTED item, or (for the latest
    // started item) until now / the locked end time.
    let actualDurationSecs: number | null = null;
    if (actualStartMs !== null) {
      let nextStartedMs: number | null = null;
      for (let j = i + 1; j < actuals.length; j++) {
        const a = actuals[j];
        if (a !== null && a !== undefined) { nextStartedMs = a; break; }
      }
      const endRef = nextStartedMs ?? liveNowMs;
      actualDurationSecs = Math.max(0, Math.round((endRef - actualStartMs) / MS));
    }

    const displayStartMs =
      actualStartMs ?? (status === 'upcoming' ? projectedStartMs : expectedStartMs);

    return {
      item,
      index: i,
      cueable,
      actualStartMs,
      expectedStartMs,
      projectedStartMs,
      displayStartMs,
      varianceSecs,
      elapsedSecs,
      actualDurationSecs,
      status,
    };
  });

  const currentRow = currentIndex >= 0 ? rows[currentIndex] : undefined;
  const serviceDriftSecs = currentRow?.varianceSecs ?? 0;

  const totalAllottedSecs = planData.reduce((sum, it) => sum + it.allottedSecs, 0);
  const skippedAllottedSecs = planData.reduce<number>(
    (n, it) => (skip.has(it.id) ? n + it.allottedSecs : n), 0);
  const startedCount = actuals.reduce<number>((n, a) => (a !== null ? n + 1 : n), 0);
  const cueableCount = planData.reduce<number>(
    (n, it) => (isCueable(it) && !skip.has(it.id) ? n + 1 : n), 0);

  // Projected end: locked actual end if the service has ended; otherwise the
  // projection anchor + remaining allotted (skipped items removed).
  const projectedEndMs = ended
    ? endedAtMs
    : projRef !== null
      ? projRef + (totalAllottedSecs - skippedAllottedSecs) * MS
      : null;

  return {
    rows,
    currentIndex,
    nextCueableIndex: nextCueableIndex(planData, currentIndex, opts.skippedIds ?? []),
    serviceDriftSecs,
    totalAllottedSecs,
    startedCount,
    cueableCount,
    ended,
    endedAtMs,
    projectedEndMs,
  };
}
