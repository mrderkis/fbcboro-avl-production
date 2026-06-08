/**
 * Server-side Live control — the shared engine used by the Companion HTTP route
 * (src/app/api/live/[action]) and the scheduled auto-start. It mirrors what the
 * operator UI does (advance/back/start/end) but runs entirely on the server, so
 * an external trigger or a timer can drive the service.
 *
 * NO external API calls: it assembles from the cache/data-pool (same as the UI's
 * loadLivePlanAction) and persists to live-runtime.json.
 */

import { getIo } from '@/lib/io-singleton';
import { assembleLivePlan, readCurrentPlanMeta } from './assemble';
import { persistRunState } from './runtimeStore';
import {
  nextCue, backCue, isLastCue, findCurrentIndex, pickShowRun,
} from './engine';
import type { LivePlan, PlanItem, RunState, RunTiming, ServiceRun } from './types';

export type LiveCommand = 'next' | 'back' | 'start' | 'end';

export interface ControlResult {
  ok: boolean;
  command: LiveCommand;
  serviceId?: string;
  /** Resulting current item index within the service (-1 = not started). */
  currentIndex?: number;
  ended?: boolean;
  error?: string;
}

/** Run timings for pickShowRun, derived from an assembled plan. */
function timingsOf(plan: LivePlan): RunTiming[] {
  return Object.values(plan.runs).map(r => ({
    id: r.id,
    scheduledStartMs: r.scheduledStartIso ? safeMs(r.scheduledStartIso) : null,
    endedAtMs: r.endedAtIso ? safeMs(r.endedAtIso) : null,
    started: Object.keys(r.actualStarts).length > 0,
  }));
}

function safeMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function itemsOf(plan: LivePlan, run: ServiceRun): PlanItem[] {
  const byId = new Map(plan.planData.map(p => [p.id, p]));
  return run.itemIds.map(id => byId.get(id)).filter((p): p is PlanItem => !!p);
}

/** Persist + broadcast a run's new state (mirrors saveRunAction). */
async function commit(planId: string, serviceId: string, state: RunState): Promise<void> {
  const io = getIo();
  io?.emit('live:run', { serviceId, state });
  await persistRunState(planId || 'static', serviceId, state);
  try { io?.emit('live:update', await assembleLivePlan()); } catch { /* backstop only */ }
}

/**
 * Apply a command to a specific service (or the auto-selected current one).
 * Returns a small result describing what happened.
 */
export async function runLiveCommand(
  command: LiveCommand,
  opts: { serviceId?: string; nowMs?: number } = {},
): Promise<ControlResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const plan = await assembleLivePlan();
  const { planId } = await readCurrentPlanMeta();

  // Resolve which service to act on: explicit id, else the show's current pick.
  const serviceId = opts.serviceId ?? pickShowRun(timingsOf(plan))?.runId;
  const run = serviceId ? plan.runs[serviceId] : undefined;
  if (!run || !serviceId) {
    return { ok: false, command, error: 'No active service to control' };
  }

  const items = itemsOf(plan, run);
  const base: RunState = {
    actualStarts: run.actualStarts,
    skippedIds: run.skippedIds,
    endedAtIso: run.endedAtIso,
  };

  let next: RunState;
  switch (command) {
    case 'start': {
      // Cue the first advanceable item (no-op if already started).
      if (findCurrentIndex(items, run.actualStarts) >= 0) { next = base; break; }
      next = { ...base, actualStarts: nextCue(run.actualStarts, items, nowMs, run.skippedIds) };
      break;
    }
    case 'next': {
      if (run.endedAtIso) return { ok: false, command, serviceId, error: 'Service already ended' };
      // On the last cueable item, Next ends the service.
      if (isLastCue(run.actualStarts, items, run.skippedIds)) {
        next = { ...base, endedAtIso: new Date(nowMs).toISOString() };
      } else {
        next = { ...base, actualStarts: nextCue(run.actualStarts, items, nowMs, run.skippedIds) };
      }
      break;
    }
    case 'back': {
      // If ended, reopen; else step the current cue back.
      next = run.endedAtIso
        ? { ...base, endedAtIso: undefined }
        : { ...base, actualStarts: backCue(run.actualStarts, items) };
      break;
    }
    case 'end': {
      next = { ...base, endedAtIso: new Date(nowMs).toISOString() };
      break;
    }
    default:
      return { ok: false, command, error: `Unknown command: ${String(command)}` };
  }

  await commit(planId, serviceId, next);
  return {
    ok: true,
    command,
    serviceId,
    currentIndex: findCurrentIndex(items, next.actualStarts),
    ended: !!next.endedAtIso,
  };
}

/**
 * Auto-start checker — call on a short interval. For each service whose scheduled
 * start time has just arrived (within a grace window) and which hasn't been
 * started or ended yet, cue its first item automatically. Idempotent: once a
 * service has any actual start it's skipped, so it only fires once.
 *
 * Grace window: fire when now is in [scheduled, scheduled + GRACE_MS]. The 2-min
 * grace covers timer jitter and a server restart shortly after the hour; beyond
 * that we assume a human is driving and don't surprise-start a late service.
 */
const AUTO_START_GRACE_MS = 2 * 60 * 1000;

export async function checkAutoStart(nowMs: number = Date.now()): Promise<string[]> {
  const plan = await assembleLivePlan();
  const started: string[] = [];
  for (const run of Object.values(plan.runs)) {
    if (run.endedAtIso) continue;
    if (Object.keys(run.actualStarts).length > 0) continue; // already running
    const schMs = run.scheduledStartIso ? safeMs(run.scheduledStartIso) : null;
    if (schMs === null) continue;
    if (nowMs >= schMs && nowMs <= schMs + AUTO_START_GRACE_MS) {
      const r = await runLiveCommand('start', { serviceId: run.id, nowMs });
      if (r.ok) started.push(run.id);
    }
  }
  return started;
}
