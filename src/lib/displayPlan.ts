/**
 * Which plan order /monitor2's right-hand panel shows.
 *
 * It follows whatever names are on the consoles: when a saved console-names
 * list (e.g. "Christmas Presentation") was the last push, the panel shows that
 * list's plan; otherwise This week's. A list's order is fetched once when it is
 * pushed (pushNow) and stored with the list, so this module reads disk only —
 * no PCO calls.
 */

import type { PcoPlanItem } from './pco';
import { readConsoleNames, readSavedLists } from './consoleNames/store';
import { readRuntime, type ArchivedItem } from './live/runtimeStore';

/** Plan order of the saved list now on the consoles, or null when This week's names are on them. */
export async function pushedListPlanItems(): Promise<PcoPlanItem[] | null> {
  try {
    const doc = await readConsoleNames();
    const at = doc?.lastPush?.list ? doc.lastPush.at : null;
    if (!at) return null;
    const list = (await readSavedLists()).find(l => l.lastPush?.at === at);
    return list?.planItems?.length ? list.planItems : null;
  } catch {
    return null;
  }
}

/** This week's plan order from the live-runtime.json snapshot (empty if none). */
export async function snapshotPlanItems(planId: string): Promise<PcoPlanItem[]> {
  try {
    const runtime = await readRuntime();
    return (runtime.plans[planId]?.items ?? []).map(toPlanItem);
  } catch {
    return [];
  }
}

/** live-runtime.json snapshot item -> the shape PlanOrderPanel renders.
 *  Snapshot items are stored in plan order, so position stands in for PCO's
 *  `sequence`; header items carry no `header` of their own. */
function toPlanItem(item: ArchivedItem, index: number): PcoPlanItem {
  const t = (item.itemType ?? 'item').toLowerCase();
  const itemType: PcoPlanItem['itemType'] =
    t === 'song' || t === 'header' || t === 'media' ? t : 'item';
  return {
    id:       item.id,
    title:    item.title,
    sequence: index + 1,
    itemType,
    header:   itemType === 'header' ? null : (item.header ?? null),
  };
}
