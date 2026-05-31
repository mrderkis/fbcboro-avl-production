import { readFile, writeFile, mkdir } from 'fs/promises';
import path from 'path';
import type { ActualStarts } from './types';

/**
 * Runtime store for operator-generated cue timestamps. This is the ONLY mutable,
 * operator-owned state — kept separate from the PCO-derived order of service so
 * a plan refresh never wipes the cues. Keyed by service id within a planId; when
 * the planId changes (a new week) the stored runs reset.
 */
const RUNTIME_PATH = path.join(process.cwd(), 'src', 'data', 'live-runtime.json');

export interface LiveRuntime {
  /** The PCO plan id these cues belong to ("static" for the sample plan). */
  planId: string;
  /** service id → its actual-start timestamps. */
  runs: Record<string, { actualStarts: ActualStarts }>;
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
 * Persist one service's actual-start map for the given plan. If the stored
 * planId differs from `planId`, the runtime is reset to this plan first (so cues
 * from last week never bleed into a new plan). Returns the updated runtime.
 */
export async function persistRunActualStarts(
  planId: string,
  serviceId: string,
  actualStarts: ActualStarts,
): Promise<LiveRuntime> {
  const current = await readRuntime();
  const base: LiveRuntime =
    current.planId === planId ? current : { planId, runs: {} };
  const next: LiveRuntime = {
    planId,
    runs: { ...base.runs, [serviceId]: { actualStarts } },
  };
  await writeRuntime(next);
  return next;
}

/** Look up stored actual-starts for one service, or {} if absent / stale plan. */
export function runtimeStartsFor(
  runtime: LiveRuntime,
  planId: string,
  serviceId: string,
): ActualStarts {
  if (runtime.planId !== planId) return {};
  return runtime.runs[serviceId]?.actualStarts ?? {};
}
