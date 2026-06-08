import { readFile, writeFile, mkdir } from 'fs/promises';
import path from 'path';
import type { ActualStarts, RunState } from './types';

/**
 * Runtime store for operator-generated Live state — the ONLY mutable, operator-
 * owned data, kept separate from the PCO-derived order of service so a plan
 * refresh never wipes it.
 *
 * v2 schema: every plan we've run is ARCHIVED by planId (not just the current
 * week), with a snapshot of its item titles/lengths and per-service run state.
 * That lets the Plans dashboard view & edit past services with NO PCO call —
 * everything it needs is on disk. The old flat { planId, runs } shape is read
 * and migrated forward automatically.
 */
const RUNTIME_PATH = path.join(process.cwd(), 'src', 'data', 'live-runtime.json');

/** One service's operator-owned state. */
export interface StoredRun {
  actualStarts: ActualStarts;
  skippedIds?: string[];
  endedAtIso?: string;
}

/** Snapshot of one plan item (so the dashboard renders without PCO). */
export interface ArchivedItem {
  id: string;
  title: string;
  allottedSecs: number;
  header?: string;
  itemType?: string;
}

/** Snapshot of one service's ordering within a plan. */
export interface ArchivedService {
  id: string;
  label: string;
  scheduledStartIso?: string;
  itemIds: string[];
}

/** A full archived plan: structure snapshot + per-service run state. */
export interface ArchivedPlan {
  planId: string;
  title: string;
  /** Plan date (ISO), for sorting/labeling in the dashboard. */
  date?: string;
  items: ArchivedItem[];
  services: ArchivedService[];
  runs: Record<string, StoredRun>;
  /** Service ids hidden from the live displays (show/hide toggle). */
  hiddenServiceIds?: string[];
  /** Last time anything in this plan was written. */
  updatedAt: string;
}

export interface LiveRuntime {
  /** planId of the plan currently being run. */
  currentPlanId: string;
  /** All plans we've ever recorded, keyed by planId. */
  plans: Record<string, ArchivedPlan>;
}

/** Legacy flat shape (pre-archive) — read for one-time migration. */
interface LegacyRuntime {
  planId?: string;
  runs?: Record<string, StoredRun>;
}

const EMPTY: LiveRuntime = { currentPlanId: '', plans: {} };

function nowIso(): string {
  return new Date().toISOString();
}

export async function readRuntime(): Promise<LiveRuntime> {
  try {
    const raw = await readFile(RUNTIME_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<LiveRuntime> & LegacyRuntime;

    // Already v2.
    if (parsed.plans && typeof parsed.plans === 'object') {
      return { currentPlanId: parsed.currentPlanId ?? '', plans: parsed.plans };
    }

    // Migrate legacy { planId, runs } → one archived plan (no item snapshot yet;
    // the next assemble() fills it in).
    if (parsed.planId) {
      return {
        currentPlanId: parsed.planId,
        plans: {
          [parsed.planId]: {
            planId: parsed.planId,
            title: 'Service',
            items: [],
            services: [],
            runs: parsed.runs ?? {},
            updatedAt: nowIso(),
          },
        },
      };
    }
    return structuredClone(EMPTY);
  } catch {
    return structuredClone(EMPTY);
  }
}

export async function writeRuntime(data: LiveRuntime): Promise<void> {
  await mkdir(path.dirname(RUNTIME_PATH), { recursive: true });
  await writeFile(RUNTIME_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

/** Ensure an ArchivedPlan exists for planId, creating an empty shell if not. */
function ensurePlan(rt: LiveRuntime, planId: string): ArchivedPlan {
  const existing = rt.plans[planId];
  if (existing) return existing;
  const fresh: ArchivedPlan = {
    planId, title: 'Service', items: [], services: [], runs: {}, updatedAt: nowIso(),
  };
  rt.plans[planId] = fresh;
  return fresh;
}

/**
 * Persist one service's run state under its plan, and mark that plan current.
 * Creates the plan archive entry if needed. Returns the updated runtime.
 */
export async function persistRunState(
  planId: string,
  serviceId: string,
  state: RunState,
): Promise<LiveRuntime> {
  const rt = await readRuntime();
  rt.currentPlanId = planId;
  const plan = ensurePlan(rt, planId);
  plan.runs = {
    ...plan.runs,
    [serviceId]: {
      actualStarts: state.actualStarts,
      skippedIds: state.skippedIds,
      ...(state.endedAtIso ? { endedAtIso: state.endedAtIso } : {}),
    },
  };
  plan.updatedAt = nowIso();
  await writeRuntime(rt);
  return rt;
}

/**
 * Edit a single item's actual-start time for one service of any plan (current or
 * past) — used by the plans dashboard's inline time editing. Pass `iso = null`
 * to clear that item's time. Does NOT change which plan is "current". Returns the
 * updated runtime.
 */
export async function setItemActualStart(
  planId: string,
  serviceId: string,
  itemId: string,
  iso: string | null,
): Promise<LiveRuntime> {
  const rt = await readRuntime();
  const plan = ensurePlan(rt, planId);
  const run = plan.runs[serviceId] ?? { actualStarts: {} };
  const actualStarts: Record<string, string> = { ...run.actualStarts };
  if (iso === null) delete actualStarts[itemId];
  else actualStarts[itemId] = iso;
  plan.runs = { ...plan.runs, [serviceId]: { ...run, actualStarts } };
  plan.updatedAt = nowIso();
  await writeRuntime(rt);
  return rt;
}

/**
 * Update a plan's structure snapshot (title/date/items/services) from the freshly
 * assembled plan. Called by assemble() so the archive stays current for the
 * dashboard without any extra PCO call. Only writes if something actually
 * changed, to avoid churn. Returns nothing (best-effort).
 */
export async function snapshotPlanStructure(snapshot: {
  planId: string;
  title: string;
  date?: string;
  items: ArchivedItem[];
  services: ArchivedService[];
}): Promise<void> {
  if (!snapshot.planId) return;
  const rt = await readRuntime();
  const plan = ensurePlan(rt, snapshot.planId);
  const sameItems = JSON.stringify(plan.items) === JSON.stringify(snapshot.items);
  const sameServices = JSON.stringify(plan.services) === JSON.stringify(snapshot.services);
  // assemble() only ever snapshots the genuinely-current plan (the one PCO/the
  // sample resolves to), so this is the authoritative source of "current" — set
  // it here rather than only when a run is saved (which left it pointing at last
  // week's plan if a new week's plan hadn't been run yet).
  const currentChanged = rt.currentPlanId !== snapshot.planId;
  if (currentChanged) rt.currentPlanId = snapshot.planId;
  if (!currentChanged && plan.title === snapshot.title && plan.date === snapshot.date && sameItems && sameServices) {
    return; // nothing changed
  }
  plan.title = snapshot.title;
  plan.date = snapshot.date;
  plan.items = snapshot.items;
  plan.services = snapshot.services;
  plan.updatedAt = nowIso();
  await writeRuntime(rt);
}

/** Look up stored run state for one service of a plan. */
export function runtimeStateFor(
  runtime: LiveRuntime,
  planId: string,
  serviceId: string,
): { actualStarts: ActualStarts; skippedIds: string[]; endedAtIso?: string } {
  const run = runtime.plans[planId]?.runs[serviceId];
  return {
    actualStarts: run?.actualStarts ?? {},
    skippedIds: run?.skippedIds ?? [],
    ...(run?.endedAtIso ? { endedAtIso: run.endedAtIso } : {}),
  };
}

/** Hidden service ids for a plan (services toggled off on the displays). */
export function hiddenServiceIdsFor(runtime: LiveRuntime, planId: string): string[] {
  return runtime.plans[planId]?.hiddenServiceIds ?? [];
}

/** Toggle a service's hidden flag for a plan; returns the updated runtime. */
export async function setServiceHidden(
  planId: string,
  serviceId: string,
  hidden: boolean,
): Promise<LiveRuntime> {
  const rt = await readRuntime();
  const plan = ensurePlan(rt, planId);
  const set = new Set(plan.hiddenServiceIds ?? []);
  if (hidden) set.add(serviceId); else set.delete(serviceId);
  plan.hiddenServiceIds = [...set];
  plan.updatedAt = nowIso();
  await writeRuntime(rt);
  return rt;
}
