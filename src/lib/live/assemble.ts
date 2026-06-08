/**
 * Assembles the runtime LivePlan for the /live feature by combining:
 *   1. the PCO order of service + per-item length + service-time membership
 *      (pcoPlan.ts — shared, rate-limited, cached), and
 *   2. the operator's stored cue timestamps (runtimeStore.ts),
 * mapped onto the church's fixed service times (config/serviceTimes.ts).
 *
 * Falls back to the static sample plan (store.ts) when PCO is unavailable, so
 * the page always renders.
 */

import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { SERVICE_TIMES, localHHMM } from '@/config/serviceTimes';
import { fetchPcoLivePlan, type PcoLivePlan } from './pcoPlan';
import { readRuntime, runtimeStateFor, snapshotPlanStructure, hiddenServiceIdsFor } from './runtimeStore';
import { readSamplePlan } from './store';
import type { LivePlan, PlanItem, ServiceRun } from './types';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

/** Read the current plan id/title/date from the already-synced data pool. */
export async function readCurrentPlanMeta(): Promise<{ planId: string; title: string; date?: string }> {
  try {
    const pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as Partial<DataPool>;
    return { planId: pool.planId ?? '', title: pool.planTitle ?? 'Service', date: pool.planDate };
  } catch {
    return { planId: '', title: 'Service' };
  }
}

/** Persist a structure snapshot of the assembled plan to the archive (no PCO). */
async function archiveSnapshot(plan: LivePlan, date?: string): Promise<void> {
  try {
    await snapshotPlanStructure({
      planId: plan.planId,
      title: plan.title,
      date,
      items: plan.planData.map(i => ({
        id: i.id, title: i.title, allottedSecs: i.allottedSecs,
        ...(i.header ? { header: i.header } : {}),
        ...(i.itemType ? { itemType: i.itemType } : {}),
      })),
      services: Object.values(plan.runs).map(r => ({
        id: r.id, label: r.label,
        ...(r.scheduledStartIso ? { scheduledStartIso: r.scheduledStartIso } : {}),
        itemIds: r.itemIds,
      })),
    });
  } catch { /* best-effort archive */ }
}

/** Build LivePlan from a fetched PCO plan + stored cues. */
async function assembleFromPco(
  planId: string,
  title: string,
  pco: PcoLivePlan,
): Promise<LivePlan> {
  const runtime = await readRuntime();

  // Static plan data = the full ordered item union.
  const ordered = [...pco.items].sort((a, b) => a.sequence - b.sequence);
  const planData: PlanItem[] = ordered.map(it => ({
    id: it.id,
    title: it.title,
    allottedSecs: it.lengthSeconds,
    header: it.header ?? undefined,
    leader: it.leader ?? undefined,
    note: it.notes ?? undefined,
    itemType: it.itemType,
    sequence: it.sequence,
  }));

  // Map each configured service time to a PCO plan_time by local HH:MM.
  const hidden = new Set(hiddenServiceIdsFor(runtime, planId));
  const runs: Record<string, ServiceRun> = {};
  for (const svc of SERVICE_TIMES) {
    if (hidden.has(svc.id)) continue; // hidden via the plans dashboard
    const match = pco.serviceTimes.find(pt => localHHMM(pt.startsAt) === svc.hhmm);
    const planTimeId = match?.id ?? null;

    // Items appearing at this service, in sequence order. An item with null
    // membership (no item_time info) shows at every service. If filtering yields
    // nothing (e.g. no matching plan_time), fall back to the whole plan so the
    // run is never accidentally empty.
    let itemIds = ordered
      .filter(it =>
        planTimeId === null
          ? true
          : it.appearsAtPlanTimeIds === null || it.appearsAtPlanTimeIds.includes(planTimeId),
      )
      .map(it => it.id);
    if (itemIds.length === 0) itemIds = ordered.map(it => it.id);

    const state = runtimeStateFor(runtime, planId, svc.id);
    runs[svc.id] = {
      id: svc.id,
      label: svc.label,
      scheduledStartIso: match?.startsAt,
      itemIds,
      actualStarts: state.actualStarts,
      skippedIds: state.skippedIds,
      ...(state.endedAtIso ? { endedAtIso: state.endedAtIso } : {}),
    };
  }

  return { version: 1, title, planId, planData, runs };
}

/** Take the static sample and backfill itemIds + merged cues so it conforms. */
async function assembleFromSample(): Promise<LivePlan> {
  const sample = await readSamplePlan();
  const runtime = await readRuntime();
  const allIds = sample.planData.map(p => p.id);
  const runs: Record<string, ServiceRun> = {};
  for (const [id, run] of Object.entries(sample.runs)) {
    const state = runtimeStateFor(runtime, sample.planId, id);
    runs[id] = {
      ...run,
      itemIds: run.itemIds && run.itemIds.length > 0 ? run.itemIds : allIds,
      actualStarts: state.actualStarts,
      skippedIds: state.skippedIds,
      ...(state.endedAtIso ? { endedAtIso: state.endedAtIso } : {}),
    };
  }
  return { ...sample, runs };
}

/**
 * Assemble the LivePlan to render. Tries PCO first (cached/good-citizen), falls
 * back to the static sample when PCO has no usable data.
 */
export async function assembleLivePlan(): Promise<LivePlan> {
  const { planId, title, date } = await readCurrentPlanMeta();
  if (planId) {
    const pco = await fetchPcoLivePlan(planId);
    if (pco && pco.items.length > 0) {
      const plan = await assembleFromPco(planId, title, pco);
      await archiveSnapshot(plan, date);
      return plan;
    }
  }
  const sample = await assembleFromSample();
  await archiveSnapshot(sample);
  return sample;
}
