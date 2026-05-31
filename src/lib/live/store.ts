import { readFile } from 'fs/promises';
import path from 'path';
import type { LivePlan } from './types';

/**
 * Static fallback plan — used only when PCO is unavailable (no creds, cold cache
 * during blackout, or fetch error). Lets /live render something usable offline /
 * in development. The real order of service comes from assemble.ts → pcoPlan.ts.
 */
const LIVE_PLAN_PATH = path.join(process.cwd(), 'src', 'data', 'live-plan.json');

export const EMPTY_LIVE_PLAN: LivePlan = {
  version: 1,
  title: 'No plan loaded',
  planId: 'static',
  planData: [],
  runs: {},
};

/** Read the static sample plan document. Returns an empty plan if missing. */
export async function readSamplePlan(): Promise<LivePlan> {
  try {
    const raw = await readFile(LIVE_PLAN_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<LivePlan>;
    return {
      version: 1,
      title: parsed.title ?? 'Sample plan',
      planId: parsed.planId ?? 'static',
      planData: parsed.planData ?? [],
      runs: parsed.runs ?? {},
    };
  } catch {
    return structuredClone(EMPTY_LIVE_PLAN);
  }
}
