import { readFile, writeFile, mkdir } from 'fs/promises';
import path from 'path';
import type { ActualStarts, RunState } from './types';

/**
 * Runtime store for operator-generated state (cue timestamps, skips, end time).
 * This is the ONLY mutable, operator-owned data — kept separate from the
 * PCO-derived order of service so a plan refresh never wipes it. Keyed by service
 * id within a planId; when the planId changes (a new week) the stored runs reset.
 */
const RUNTIME_PATH = path.join(process.cwd(), 'src', 'data', 'live-runtime.json');

/** One stored run's mutable state. */
export interface StoredRun {
  actualStarts: ActualStarts;
  skippedIds?: string[];
  endedAtIso?: string;
}

export interface LiveRuntime {
  /** The PCO plan id these runs belong to ("static" for the sample plan). */
  planId: string;
  /** service id → its stored state. */
  runs: Record<string, StoredRun>;
}

const EMPTY: LiveRuntime = { planId: '', runs: {} };

export async function readRuntime(): Promise<LiveRuntime> {
  try {
    const raw = await readFile(RUNTIME_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<LiveRuntime>;
    return { planId: parsed.planId ?? '', runs: parsed.runs ?? {} };
  } catch {
    return structuredClone(EMPTY);
  }
}

export async function writeRuntime(data: LiveRuntime): Promise<void> {
  await mkdir(path.dirname(RUNTIME_PATH), { recursive: true });
  await writeFile(RUNTIME_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Persist one service's full run state for the given plan. If the stored planId
 * differs from `planId`, the runtime resets to this plan first (so last week's
 * cues never bleed into a new plan). Returns the updated runtime.
 */
export async function persistRunState(
  planId: string,
  serviceId: string,
  state: RunState,
): Promise<LiveRuntime> {
  const current = await readRuntime();
  const base: LiveRuntime =
    current.planId === planId ? current : { planId, runs: {} };
  const stored: StoredRun = {
    actualStarts: state.actualStarts,
    skippedIds: state.skippedIds,
    ...(state.endedAtIso ? { endedAtIso: state.endedAtIso } : {}),
  };
  const next: LiveRuntime = {
    planId,
    runs: { ...base.runs, [serviceId]: stored },
  };
  await writeRuntime(next);
  return next;
}

/** Look up stored state for one service, or empty if absent / stale plan. */
export function runtimeStateFor(
  runtime: LiveRuntime,
  planId: string,
  serviceId: string,
): { actualStarts: ActualStarts; skippedIds: string[]; endedAtIso?: string } {
  if (runtime.planId !== planId) return { actualStarts: {}, skippedIds: [] };
  const run = runtime.runs[serviceId];
  return {
    actualStarts: run?.actualStarts ?? {},
    skippedIds: run?.skippedIds ?? [],
    ...(run?.endedAtIso ? { endedAtIso: run.endedAtIso } : {}),
  };
}
