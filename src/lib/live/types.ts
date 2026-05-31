/**
 * Localized "Planning Center Live" clone — strict state model.
 *
 * Design rules (from the production spec):
 *  - NO live external API in the hot path. The order of service is pulled from
 *    Planning Center via the SHARED, rate-limited fetch (see pcoPlan.ts) and
 *    cached; the page falls back to a static sample when PCO is unavailable.
 *  - The static rundown (`planData`) is treated as immutable at runtime.
 *  - Each Sunday service is a separate "run" with its own `actualStarts` map and
 *    its own ordered `itemIds` (so each service shows only the items scheduled
 *    for that service time).
 *  - We store ONLY absolute timestamps of when items actually began. No
 *    countdowns, no time-remaining, no drift values are ever persisted — every
 *    variance number is derived on the fly by engine.ts.
 */

/** A single static plan/rundown item. Immutable at runtime. */
export interface PlanItem {
  /** Stable unique id — the key used in every `actualStarts` map. */
  id: string;
  /** Operator-facing title (e.g. "Worship Set 1"). */
  title: string;
  /** Planned duration in seconds (PCO item length). */
  allottedSecs: number;
  /** Optional section grouping label (e.g. "Pre-Service", "Message"). */
  header?: string;
  /** Optional free-form note shown to the operator (PCO item description). */
  note?: string;
  /** Song leader / responsible person, parsed from the PCO item description. */
  leader?: string;
  /** PCO item_type, when sourced from PCO ('song' | 'header' | 'item' | 'media'). */
  itemType?: string;
  /** PCO sequence number, when available. */
  sequence?: number;
}

/**
 * Sparse map: plan-item id → ISO-8601 timestamp of when that item *actually*
 * started. An item with no entry simply hasn't been cued (or was skipped).
 * Readonly so callers are forced through the pure engine helpers to mutate.
 */
export type ActualStarts = Readonly<Record<string, string>>;

/** One service run (e.g. the 8:15 service). Holds only mutable runtime data. */
export interface ServiceRun {
  /** Stable id, also the key in `LivePlan.runs` (e.g. "svc-0815"). */
  id: string;
  /** Display label (e.g. "8:15 AM"). */
  label: string;
  /**
   * Scheduled clock start as ISO-8601 (from the matched PCO plan_time). Used as
   * the expected-start baseline anchor *before the first cue is taken*. Optional.
   */
  scheduledStartIso?: string;
  /** Ordered ids of the plan items that appear at this service time. */
  itemIds: string[];
  /** When each item actually began. The only field mutated during a service. */
  actualStarts: ActualStarts;
  /** Ids the operator explicitly marked SKIPPED (won't be cued or counted). */
  skippedIds: string[];
  /** ISO timestamp when the service was ended (locks the final time). */
  endedAtIso?: string;
}

/**
 * The full mutable runtime state of one service run — everything the operator
 * can change. Persisted by runtimeStore and passed to saveRunAction as a unit.
 */
export interface RunState {
  actualStarts: ActualStarts;
  skippedIds: string[];
  endedAtIso?: string;
}

/** The full assembled document. */
export interface LivePlan {
  version: 1;
  /** Plan display name (e.g. "Sunday — May 31"). */
  title: string;
  /** PCO plan id this was built from, or "static" for the fallback sample. */
  planId: string;
  planData: PlanItem[];
  /** Keyed by service id (e.g. "svc-0815"). */
  runs: Record<string, ServiceRun>;
}

/**
 * Lifecycle state of a single item within a run, derived (never stored).
 * 'header' marks a PCO section header — it renders as a divider but is never
 * cued, counted, or shown as "Up Next".
 */
export type ItemStatus = 'done' | 'current' | 'skipped' | 'upcoming' | 'header';

/** A fully-derived view of one plan item within one run, at a moment in time. */
export interface ComputedRow {
  item: PlanItem;
  index: number;
  /** Whether this item participates in cueing (false for PCO section headers). */
  cueable: boolean;
  /** Absolute actual start (epoch ms), or null if not yet cued. */
  actualStartMs: number | null;
  /**
   * Rigid baseline schedule (epoch ms): first-started item's actual +
   * cumulative allotted, or the run's scheduled start before anything begins.
   */
  expectedStartMs: number | null;
  /**
   * Live projection (epoch ms) rolled forward from the latest actual start.
   * For upcoming cues this is "when we'll actually hit this".
   */
  projectedStartMs: number | null;
  /** Best single value for display: actual ?? (upcoming ? projected : expected). */
  displayStartMs: number | null;
  /** actual − expected in seconds. Positive = late. null until the item starts. */
  varianceSecs: number | null;
  /** now − actualStart for the current item only; null otherwise. */
  elapsedSecs: number | null;
  /**
   * How long this item ACTUALLY ran, in seconds: for a finished item, the gap
   * until the next started item began; for the current item, the live elapsed
   * (frozen at the end time if the service has ended). null if never started.
   */
  actualDurationSecs: number | null;
  status: ItemStatus;
}

/** The complete derived state of a run at a single instant. */
export interface ServiceComputation {
  rows: ComputedRow[];
  /** Index of the active item (the latest actual start), or -1 if not started. */
  currentIndex: number;
  /** Index the next Next/▶ would cue (first cueable after current), or -1. */
  nextCueableIndex: number;
  /** Current whole-service drift in seconds (= current item's variance). */
  serviceDriftSecs: number;
  /** Sum of every item's allotted seconds. */
  totalAllottedSecs: number;
  /** How many items have an actual start. */
  startedCount: number;
  /** Count of cueable items (excludes headers AND skipped) — the "X of N" denom. */
  cueableCount: number;
  /** Whether the service has been ended (time locked). */
  ended: boolean;
  /** Locked end time (epoch ms) if ended; else null. */
  endedAtMs: number | null;
  /** Projected end (epoch ms): the locked end if ended, else the live estimate. */
  projectedEndMs: number | null;
}

/** Minimal per-run timing facts the show-view auto-follow needs. */
export interface RunTiming {
  id: string;
  /** Scheduled clock start (epoch ms), or null if unknown. */
  scheduledStartMs: number | null;
  /** Locked end time (epoch ms), or null if the run hasn't ended. */
  endedAtMs: number | null;
  /** Whether any item in the run has an actual start (service in progress). */
  started: boolean;
}

/**
 * Which service the SHOW view should display right now, and in what mode:
 *  - 'pre'       → the upcoming service hasn't started; count down to its start.
 *  - 'live'      → the service is in progress; show the running rundown.
 *  - 'next-week' → all of today's services have ended; count down to next week.
 */
export type ShowPhase = 'pre' | 'live' | 'next-week';

export interface ShowSelection {
  /** The run to display. */
  runId: string;
  phase: ShowPhase;
  /** Epoch ms to count down to for 'pre' / 'next-week'; null for 'live'. */
  countdownToMs: number | null;
}

/** Inputs to the dynamic drift calculation. */
export interface ComputeOptions {
  /** "Now" as epoch ms — passed in so the engine stays pure/testable. */
  nowMs: number;
  /** Scheduled service start (epoch ms) used as the pre-start baseline anchor. */
  scheduledStartMs?: number | null;
  /** Ids explicitly skipped — excluded from advance, counts, and projection. */
  skippedIds?: readonly string[];
  /** Locked end time (epoch ms) if the service has ended. */
  endedAtMs?: number | null;
}
