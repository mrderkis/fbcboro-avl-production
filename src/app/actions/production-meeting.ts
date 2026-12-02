'use server';

/**
 * Data for the weekly production meeting board (/production-meeting).
 *
 * Deliberately NOT built on buildMatrixPlans: the Matrix needs team rosters and
 * a per-person blockout sweep, which is dozens of PCO calls. This board only
 * cares about the run sheet, so a sync costs five calls for all three weeks —
 * two plan lists and one items call per plan.
 *
 * PCO is only ever read when someone presses SYNC. Opening the page — including
 * every reload, every second person who opens it during the meeting, and the
 * server render — reads the last synced run sheet off disk and spends nothing.
 * That keeps this board out of the rate-limit budget the rest of the app is
 * already living inside.
 *
 * The board still shows rosters, declines, blockouts, real run times and song
 * leaders. None of that is fetched here: every read is enriched from files the
 * Matrix and the Live operator already maintain on disk. See
 * src/lib/productionMeetingExtras.ts.
 */

import { readFile, writeFile, mkdir, copyFile } from 'fs/promises';
import path from 'path';
import * as pcoLogger from '@/lib/pcoApiLogger';
import {
  enrichMeetingData,
  recordSongHistory,
  PREV_SNAPSHOT_PATH,
} from '@/lib/productionMeetingExtras';
import type { TeamMember, TeamCategory } from './matrix';
import { withPcoSlot } from '@/lib/pcoConcurrency';
import { assertPcoAllowed, runManualPco } from '@/lib/pcoBlackout';
import { fetchSpecialPlans } from './matrix';
import type { SpecialPlan } from './matrix';

// ─── Public shapes ────────────────────────────────────────────────────────────

/** One categorised note off a plan item ("FOH Cue", "Lights", "Vocals", …). */
export interface MeetingNote {
  category: string;
  content: string;
}

export interface MeetingItem {
  id: string;
  title: string;
  /** PCO item_type: 'header' | 'song' | 'item' | 'media'. */
  type: string;
  sequence: number;
  /** Item length in seconds (0 for headers). */
  lengthSec: number;
  /**
   * Projected wall-clock start, ISO. Running total of item lengths from the
   * first service time. Null for headers and when the plan has no service time.
   */
  startsAt: string | null;
  /** Free-text under the item in PCO — where this team notes leaders and cues. */
  description: string;
  /** Song key ("Ab-A"), when PCO has one. */
  keyName: string;
  notes: MeetingNote[];
  /**
   * IDs of the service times this item is scheduled in — plan-time IDs, not
   * labels, so the board can line each item up under the right column heading
   * without the server and the browser having to agree on a timezone. Empty for
   * headers, and for an item excluded from every service.
   */
  serviceTimeIds: string[];
  /** PCO's own last-edited stamp. Comes free with the items call. */
  updatedAt: string;

  // ── Filled in after the sync, from other files on disk. See
  //    src/lib/productionMeetingExtras.ts — none of this costs a PCO call.

  /** Who leads this item, per PCO's assignments (via the Matrix snapshot). */
  leader?: string;
  /** "Lead", "Solo", … when the assignment carried a role. */
  leaderRole?: string;
  /** Who leads the same item in the Additional Seating room. */
  additionalSeatingLeader?: string;
  /** What this item actually took last time it ran, seconds. Null if never run. */
  actualSec?: number | null;
  /** Plan date this song last appeared on, from the board's own history. */
  lastPlayed?: string;
  /** Not present at the previous sync. */
  isNew?: boolean;
  /** Edited in PCO since the previous sync. */
  edited?: boolean;
}

export interface MeetingServiceTime {
  id: string;
  /** ISO start. Formatted browser-side so it reads in the viewer's timezone. */
  startsAt: string;
}

export type MeetingSlot = 'previous' | 'current' | 'next';

export interface MeetingPlan {
  slot: MeetingSlot;
  /** Heading shown above the column. */
  slotLabel: string;
  id: string;
  /** PCO's own formatted date string, e.g. "August 30, 2026". */
  dates: string;
  title: string;
  series: string;
  serviceTimes: MeetingServiceTime[];
  items: MeetingItem[];
  /** Sum of every item length, seconds. */
  totalLengthSec: number;
  /** False when PCO has no plan in that slot, or the fetch failed. */
  exists: boolean;
  /** Set when the fetch failed, for an honest message instead of a blank card. */
  error?: string;

  // ── Enrichment, same deal as MeetingItem above.

  /** What the service actually ran, wall clock, averaged over its services. */
  actualTotalSec?: number | null;
  /** Items that were on this plan at the previous sync and are gone now. */
  removedTitles?: string[];
  /** Roster from the Matrix snapshot — null when the Matrix hasn't seen it. */
  teams?: Record<string, TeamCategory> | null;
  /** People who declined this plan. */
  declined?: TeamMember[];
  /** Names blocked out over this plan's date. */
  blockouts?: string[];
}

export interface ProductionMeetingData {
  plans: MeetingPlan[];
  /** Choir / Kids Praise / Student Choir / Boro Community — titles only. */
  specials: SpecialPlan[];
  /**
   * ISO timestamp of the PCO read these numbers came from. Empty string when
   * nothing has ever been synced — the board says so rather than showing three
   * empty run sheets that look like PCO has no plans.
   */
  fetchedAt: string;
  /** When the Matrix last wrote the roster the team panel is showing. */
  teamsSyncedAt?: string;
  /** When data-pool.json was last refreshed. */
  poolSyncedAt?: string;
  /** The sync the "new / edited" flags are measured against. */
  comparedTo?: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const PCO_BASE = 'https://api.planningcenteronline.com/services/v2';
/** Worship Center. The production meeting only ever reviews the main room. */
const SERVICE_TYPE_ID = '22562';

/** Last successful SYNC, kept next to the app's other on-disk state. */
const SNAPSHOT_PATH = path.join(process.cwd(), 'src', 'data', 'production-meeting.json');

const SLOT_LABELS: Record<MeetingSlot, string> = {
  previous: 'Last Week',
  current:  'This Week',
  next:     'Next Week',
};

// ─── Raw PCO shapes ───────────────────────────────────────────────────────────

interface RawPlan {
  id: string;
  attributes: {
    dates: string | null;
    sort_date: string;
    title: string | null;
    series_title: string | null;
  };
  relationships?: { plan_times?: { data?: { id: string }[] } };
}

interface RawPlanTime {
  id: string;
  type: string;
  attributes: { starts_at: string; time_type: string };
}

interface RawItem {
  id: string;
  attributes: {
    title: string | null;
    item_type: string | null;
    description: string | null;
    key_name: string | null;
    length: number | null;
    sequence: number | null;
    updated_at: string | null;
  };
}

interface RawIncluded {
  id: string;
  type: string;
  attributes?: {
    category_name?: string | null;
    content?: string | null;
    exclude?: boolean | null;
  };
  relationships?: {
    item?: { data?: { id: string } | null };
    plan_time?: { data?: { id: string } | null };
  };
}

// ─── Fetch helper ─────────────────────────────────────────────────────────────
// Mirrors matrix.ts's pcoFetch. It lives here rather than being shared because
// matrix.ts is a 'use server' module: every export there has to be an async
// server action, so a plain helper can't cross the boundary.

async function pcoGet(url: string, headers: Record<string, string>, retries = 3): Promise<Response> {
  assertPcoAllowed();
  if (retries === 3) pcoLogger.recordCall(url);
  try {
    const res = await withPcoSlot(() => fetch(url, { headers }));
    if (res.status === 429 && retries > 0) {
      const retryAfter = res.headers.get('Retry-After');
      const wait = retryAfter ? parseInt(retryAfter, 10) : 20;
      pcoLogger.record429(wait);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return pcoGet(url, headers, retries - 1);
    }
    if (!res.ok && res.status !== 429) {
      pcoLogger.recordError(`${res.status} ${url.replace(/\?.*$/, '').slice(-60)}`);
    }
    return res;
  } catch (err) {
    if (retries > 0) {
      await new Promise((r) => setTimeout(r, (4 - retries) * 2000));
      return pcoGet(url, headers, retries - 1);
    }
    pcoLogger.recordError(`network: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`);
    throw err;
  }
}

// ─── Builders ─────────────────────────────────────────────────────────────────

/** Service-type plan times for one plan, earliest first. Rehearsals are dropped. */
function serviceTimesFor(plan: RawPlan, included: RawPlanTime[]): MeetingServiceTime[] {
  const mine = new Set((plan.relationships?.plan_times?.data ?? []).map((r) => r.id));
  return included
    .filter((t) => t.type === 'PlanTime' && t.attributes.time_type === 'service' && mine.has(t.id))
    .sort((a, b) => Date.parse(a.attributes.starts_at) - Date.parse(b.attributes.starts_at))
    .map((t) => ({ id: t.id, startsAt: t.attributes.starts_at }));
}

function emptyPlan(slot: MeetingSlot, plan?: RawPlan, error?: string): MeetingPlan {
  return {
    slot,
    slotLabel: SLOT_LABELS[slot],
    id: plan?.id ?? '',
    dates: plan?.attributes.dates ?? (error ? '' : 'No plan'),
    title: plan?.attributes.title ?? '',
    series: plan?.attributes.series_title ?? '',
    serviceTimes: [],
    items: [],
    totalLengthSec: 0,
    exists: false,
    ...(error ? { error } : {}),
  };
}

async function buildPlan(
  slot: MeetingSlot,
  plan: RawPlan | undefined,
  planTimes: RawPlanTime[],
  headers: Record<string, string>,
): Promise<MeetingPlan> {
  const base = emptyPlan(slot, plan);
  if (!plan) return base;

  const serviceTimes = serviceTimesFor(plan, planTimes);
  base.serviceTimes = serviceTimes;

  let raw: { data?: RawItem[]; included?: RawIncluded[] };
  try {
    const res = await pcoGet(
      `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans/${plan.id}/items` +
        `?per_page=100&include=item_times,item_notes`,
      headers,
    );
    if (!res.ok) return { ...base, error: `PCO returned ${res.status}` };
    raw = (await res.json()) as { data?: RawItem[]; included?: RawIncluded[] };
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : 'fetch failed' };
  }

  const included = raw.included ?? [];

  // itemId → notes, in the order PCO listed them (which follows the category
  // order configured in Services, so the columns read consistently week to week).
  const notesByItem = new Map<string, MeetingNote[]>();
  for (const inc of included) {
    if (inc.type !== 'ItemNote') continue;
    const itemId = inc.relationships?.item?.data?.id;
    const content = (inc.attributes?.content ?? '').trim();
    if (!itemId || !content) continue;
    const list = notesByItem.get(itemId) ?? [];
    list.push({ category: inc.attributes?.category_name?.trim() || 'Note', content });
    notesByItem.set(itemId, list);
  }

  // itemId → the service times it actually runs in. PCO emits one ItemTime row
  // per service time carrying an `exclude` flag; an item with no rows at all
  // (headers, and anything PCO hasn't split) counts as running in every service.
  const serviceTimeIds = new Set(serviceTimes.map((t) => t.id));
  const timesByItem = new Map<string, string[]>();
  for (const inc of included) {
    if (inc.type !== 'ItemTime') continue;
    const itemId = inc.relationships?.item?.data?.id;
    const ptId = inc.relationships?.plan_time?.data?.id;
    if (!itemId || !ptId || !serviceTimeIds.has(ptId)) continue;
    const list = timesByItem.get(itemId) ?? [];
    if (inc.attributes?.exclude !== true) list.push(ptId);
    timesByItem.set(itemId, list);
  }

  const ordered = [...(raw.data ?? [])].sort(
    (a, b) => (a.attributes.sequence ?? 0) - (b.attributes.sequence ?? 0),
  );

  // Running clock: item lengths accumulated from the first service time, so the
  // board shows when each item is expected to hit rather than just how long it is.
  const firstStart = serviceTimes[0] ? Date.parse(serviceTimes[0].startsAt) : NaN;
  let offsetSec = 0;
  let totalLengthSec = 0;

  const items: MeetingItem[] = ordered.map((item) => {
    const a = item.attributes;
    const type = a.item_type || 'item';
    const lengthSec = Math.max(0, a.length ?? 0);
    const isHeader = type === 'header';

    const startsAt =
      !isHeader && Number.isFinite(firstStart)
        ? new Date(firstStart + offsetSec * 1000).toISOString()
        : null;

    if (!isHeader) {
      offsetSec += lengthSec;
      totalLengthSec += lengthSec;
    }

    const ptIds = timesByItem.get(item.id);
    const serviceTimeIds = isHeader
      ? []
      : ptIds === undefined
        ? serviceTimes.map((t) => t.id)                    // no rows → all services
        : serviceTimes.filter((t) => ptIds.includes(t.id)).map((t) => t.id);

    return {
      id: item.id,
      title: a.title || 'Untitled',
      type,
      sequence: a.sequence ?? 0,
      lengthSec,
      startsAt,
      description: (a.description ?? '').trim(),
      keyName: (a.key_name ?? '').trim(),
      notes: notesByItem.get(item.id) ?? [],
      serviceTimeIds,
      updatedAt: a.updated_at ?? '',
    };
  });

  return { ...base, items, totalLengthSec, exists: true };
}

// ─── Snapshot on disk ─────────────────────────────────────────────────────────

/** Three empty slots — what the board shows before its first ever sync. */
function emptySnapshot(): ProductionMeetingData {
  return {
    plans: [emptyPlan('previous'), emptyPlan('current'), emptyPlan('next')],
    specials: [],
    fetchedAt: '',
  };
}

/**
 * The last synced run sheet. A missing or unreadable file is not an error — it
 * just means nobody has pressed SYNC on this box yet.
 */
async function readSnapshot(): Promise<ProductionMeetingData> {
  try {
    const parsed = JSON.parse(await readFile(SNAPSHOT_PATH, 'utf-8')) as ProductionMeetingData;
    if (!Array.isArray(parsed.plans) || !parsed.plans.length) return emptySnapshot();
    return { ...emptySnapshot(), ...parsed, specials: parsed.specials ?? [] };
  } catch {
    return emptySnapshot();
  }
}

async function writeSnapshot(data: ProductionMeetingData): Promise<void> {
  await mkdir(path.dirname(SNAPSHOT_PATH), { recursive: true });
  await writeFile(SNAPSHOT_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
}

/**
 * Shared in-flight sync. Two people pressing SYNC at the same moment — which is
 * exactly what happens when the board is slow — must not double the PCO calls.
 */
declare global {
  var __PCO_MEETING_SYNC__: Promise<ProductionMeetingData> | null | undefined;
}

// ─── Assembly ─────────────────────────────────────────────────────────────────

async function build(): Promise<ProductionMeetingData> {
  const appId = process.env.PCO_APP_ID;
  const secret = process.env.PCO_SECRET;
  if (!appId || !secret) throw new Error('Missing PCO credentials');
  const headers = {
    Authorization: `Basic ${Buffer.from(`${appId}:${secret}`).toString('base64')}`,
  };

  // Most recent completed plan, then the next two. `filter=past` is ordered
  // oldest-first by default, so ask for newest-first explicitly.
  const [pastRes, futureRes] = await Promise.all([
    pcoGet(
      `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans` +
        `?filter=past&order=-sort_date&per_page=1&include=plan_times`,
      headers,
    ),
    pcoGet(
      `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans` +
        `?filter=future&order=sort_date&per_page=2&include=plan_times`,
      headers,
    ),
  ]);

  // A failed list call must NEVER read as "no plan". PCO rate-limits are shared
  // with the rest of the app, so a 429 here is entirely possible — and a board
  // that quietly claims next Sunday has no plan is worse than one that says it
  // couldn't reach Planning Center.
  const pastErr = pastRes.ok ? null : `Planning Center error ${pastRes.status}`;
  const futureErr = futureRes.ok ? null : `Planning Center error ${futureRes.status}`;

  const pastJson = pastRes.ok
    ? ((await pastRes.json()) as { data?: RawPlan[]; included?: RawPlanTime[] })
    : {};
  const futureJson = futureRes.ok
    ? ((await futureRes.json()) as { data?: RawPlan[]; included?: RawPlanTime[] })
    : {};

  const planTimes = [...(pastJson.included ?? []), ...(futureJson.included ?? [])];
  const past = pastJson.data?.[0];
  const [current, next] = futureJson.data ?? [];

  // Items for the three plans run in parallel; withPcoSlot still caps how many
  // are actually in flight against PCO at once.
  const [plans, specials] = await Promise.all([
    Promise.all([
      pastErr
        ? emptyPlan('previous', undefined, pastErr)
        : buildPlan('previous', past, planTimes, headers),
      futureErr
        ? emptyPlan('current', undefined, futureErr)
        : buildPlan('current', current, planTimes, headers),
      futureErr
        ? emptyPlan('next', undefined, futureErr)
        : buildPlan('next', next, planTimes, headers),
    ]),
    // Same source the Matrix specials column uses — titles only, no notes.
    fetchSpecialPlans().catch(() => [] as SpecialPlan[]),
  ]);

  return { plans, specials, fetchedAt: new Date().toISOString() };
}

/**
 * Board data.
 *
 * Without `force` this is a disk read and touches nothing else — that is the
 * path every page load takes.
 *
 * `force` is the SYNC button, and the only thing in this module that talks to
 * Planning Center. It runs inside runManualPco, which keeps the button working
 * if the Sunday quiet window in pcoBlackout is ever switched back on, and the
 * result is written back to disk so the next person to open the board sees it
 * without a call of their own.
 */
export async function fetchProductionMeeting(force = false): Promise<ProductionMeetingData> {
  // Enrichment runs on every read, not just on SYNC: the Live operator and the
  // Matrix keep writing their files all week, and the board should show what
  // they know now rather than what they knew at the last sync.
  if (!force) return enrichMeetingData(await readSnapshot());

  // A sync already running is the same sync this press wants.
  if (globalThis.__PCO_MEETING_SYNC__) return globalThis.__PCO_MEETING_SYNC__;

  const promise = runManualPco(build)
    .then(async (data) => {
      // Only a clean read is worth keeping. Saving a partial failure would pin
      // a half-empty run sheet on disk for everyone who opens the board next.
      if (data.plans.every((p) => !p.error)) {
        // The snapshot being replaced becomes the "before" the board diffs
        // against, so SYNC can answer "what changed since we last looked".
        await copyFile(SNAPSHOT_PATH, PREV_SNAPSHOT_PATH).catch(() => {});
        await writeSnapshot(data).catch(() => {});
        await recordSongHistory(data).catch(() => {});
      }
      globalThis.__PCO_MEETING_SYNC__ = null;
      return enrichMeetingData(data);
    })
    .catch((err: unknown) => {
      globalThis.__PCO_MEETING_SYNC__ = null;
      throw err;
    });

  globalThis.__PCO_MEETING_SYNC__ = promise;
  return promise;
}
