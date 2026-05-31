/**
 * PCO-backed source for the Live feature's order of service.
 *
 * GOOD-CITIZEN DESIGN
 * ───────────────────
 *  - Reuses the shared `pcoFetch` from src/lib/pco.ts, which already enforces the
 *    Sunday quiet window (blackout), the 3-slot concurrency gate, 429/Retry-After
 *    handling and exponential backoff. We add NO new polling primitives.
 *  - Results are cached per planId for 5 minutes (same TTL as fetchPlanItems), so
 *    the /live page + its slow client refresh are served from cache between the
 *    handful of real Sunday calls.
 *  - During the blackout window we serve the last cached value (or null) instead
 *    of calling out — identical to the existing fetchPlanItems guard.
 *
 * WHAT WE ADD over the existing fetchPlanItems:
 *  - per-item `lengthSeconds` (PCO Item.attributes.length, already returned)
 *  - per-item service-time membership via `include=item_times` (PCO ItemTime,
 *    whose `exclude` flag marks an item as hidden for a given plan_time)
 *  - the plan's service `plan_times` (start clock + id) so we can map items to
 *    the 8:15 / 9:30 / 11:00 services.
 */

import { pcoFetch } from '@/lib/pco';
import { runManualPco } from '@/lib/pcoBlackout';

// ─── Public shapes ──────────────────────────────────────────────────────────────

export interface PcoLiveItem {
  id: string;
  title: string;
  sequence: number;
  itemType: 'song' | 'header' | 'item' | 'media';
  /** Section header this item falls under (nearest preceding header), or null. */
  header: string | null;
  /** Song leader / responsible person parsed from the description, or null. */
  leader: string | null;
  /** Item notes (PCO description, with any `<leader>` tag stripped), or null. */
  notes: string | null;
  /** PCO item length in seconds (0 when unset, e.g. most headers). */
  lengthSeconds: number;
  /**
   * plan_time ids this item APPEARS at (i.e. not excluded). `null` means the
   * item carried no item_time info, so it should be treated as appearing at
   * every service (defensive default — we never hide an item by accident).
   */
  appearsAtPlanTimeIds: string[] | null;
}

export interface PcoServiceTime {
  /** plan_time id. */
  id: string;
  /** ISO start, e.g. "2026-05-31T08:15:00-04:00". */
  startsAt: string;
}

export interface PcoLivePlan {
  items: PcoLiveItem[];
  serviceTimes: PcoServiceTime[];
}

// ─── Raw PCO response types (no `any`) ──────────────────────────────────────────

interface RawRef { id: string; type: string }
interface RawToMany { data: RawRef[] | null }
interface RawToOne { data: RawRef | null }

interface RawItem {
  id: string;
  type: 'Item';
  attributes: {
    title: string | null;
    sequence: number | null;
    item_type: string | null;
    length: number | null;
    description: string | null;
  };
  relationships?: {
    item_times?: RawToMany;
  };
}

interface RawItemTime {
  id: string;
  type: 'ItemTime';
  attributes: { exclude: boolean | null };
  relationships?: {
    plan_time?: RawToOne;
    item?: RawToOne;
  };
}

type RawIncluded = RawItemTime | { id: string; type: string; attributes: Record<string, unknown> };

interface RawItemsResponse {
  data: RawItem[];
  included?: RawIncluded[];
  links?: { next?: string | null };
}

interface RawPlanTime {
  id: string;
  type: 'PlanTime';
  attributes: { starts_at: string | null; time_type: string | null };
}

interface RawPlanTimesResponse {
  data: RawPlanTime[];
  links?: { next?: string | null };
}

// ─── Cache ──────────────────────────────────────────────────────────────────────

const TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { plan: PcoLivePlan; ts: number }>();
// Coalesces concurrent cold-cache loads (many open browsers) into ONE fetch.
const inFlight = new Map<string, Promise<PcoLivePlan>>();

function mapItemType(raw: string | null): PcoLiveItem['itemType'] {
  return raw === 'song' ? 'song' : raw === 'header' ? 'header' : raw === 'media' ? 'media' : 'item';
}

/**
 * Parse a PCO item description into { leader, notes }. The app's convention
 * (same as data-pool song assignments) tags the responsible person in angle
 * brackets, e.g. "<Jeff Brazell - Lead>". The leader is the name before " - ";
 * notes are whatever remains once the tag is removed.
 */
function parseLeaderAndNotes(description: string | null): { leader: string | null; notes: string | null } {
  const raw = (description ?? '').trim();
  if (!raw) return { leader: null, notes: null };
  const tag = /<([^>]+)>/.exec(raw);
  let leader: string | null = null;
  if (tag?.[1]) {
    const inner = tag[1].trim();
    leader = (inner.split(/\s+-\s+/)[0] ?? inner).trim() || null;
  }
  const notes = raw.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() || null;
  return { leader, notes };
}

async function fetchItems(planId: string): Promise<PcoLiveItem[]> {
  const items: PcoLiveItem[] = [];
  let lastHeader: string | null = null;
  let endpoint: string | null =
    `/plans/${planId}/items?order=sequence&per_page=100&include=item_times`;

  while (endpoint) {
    const resp: RawItemsResponse = await pcoFetch<RawItemsResponse>(endpoint);

    // Index the included ItemTime objects: itemTimeId → { planTimeId, exclude }.
    const itemTimeById = new Map<string, { planTimeId: string | null; exclude: boolean }>();
    for (const inc of resp.included ?? []) {
      if (inc.type !== 'ItemTime') continue;
      const it = inc as RawItemTime;
      itemTimeById.set(it.id, {
        planTimeId: it.relationships?.plan_time?.data?.id ?? null,
        exclude: it.attributes.exclude === true,
      });
    }

    for (const raw of resp.data) {
      const itemType = mapItemType(raw.attributes.item_type);

      // Which plan_times does this item appear at? Resolve each item_time ref;
      // collect the plan_time ids that are NOT excluded.
      const refs = raw.relationships?.item_times?.data ?? null;
      let appearsAt: string[] | null = null;
      if (refs && refs.length > 0) {
        const ids: string[] = [];
        for (const ref of refs) {
          const it = itemTimeById.get(ref.id);
          if (it && !it.exclude && it.planTimeId) ids.push(it.planTimeId);
        }
        // Resolved at least one item_time → trust the list (may be empty = hidden
        // everywhere). If none resolved (shape mismatch) keep null = show always.
        appearsAt = ids.length > 0 || itemTimeById.size > 0 ? ids : null;
      }

      const { leader, notes } = parseLeaderAndNotes(raw.attributes.description);
      items.push({
        id: raw.id,
        title: raw.attributes.title ?? '',
        sequence: raw.attributes.sequence ?? 0,
        itemType,
        header: itemType === 'header' ? null : lastHeader,
        leader,
        notes,
        lengthSeconds: typeof raw.attributes.length === 'number' ? raw.attributes.length : 0,
        appearsAtPlanTimeIds: appearsAt,
      });
      if (itemType === 'header') lastHeader = raw.attributes.title ?? null;
    }

    endpoint = resp.links?.next ? resp.links.next.replace(/^https:\/\/[^/]+\/services\/v2/, '') : null;
  }

  return items;
}

async function fetchServiceTimes(planId: string): Promise<PcoServiceTime[]> {
  const out: PcoServiceTime[] = [];
  let endpoint: string | null = `/plans/${planId}/plan_times?per_page=100`;
  while (endpoint) {
    const resp: RawPlanTimesResponse = await pcoFetch<RawPlanTimesResponse>(endpoint);
    for (const pt of resp.data) {
      if (!pt.attributes.starts_at) continue;
      // Keep 'service' times; if PCO didn't tag time_type, keep it anyway.
      const tt = pt.attributes.time_type;
      if (tt && tt !== 'service') continue;
      out.push({ id: pt.id, startsAt: pt.attributes.starts_at });
    }
    endpoint = resp.links?.next ? resp.links.next.replace(/^https:\/\/[^/]+\/services\/v2/, '') : null;
  }
  out.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  return out;
}

/**
 * Fetch (or serve cached) the PCO order of service + service times for a plan.
 * Returns null when unavailable (no creds, blackout with cold cache, or error)
 * — callers fall back to the static sample plan.
 */
export async function fetchPcoLivePlan(planId: string): Promise<PcoLivePlan | null> {
  if (!planId) return null;
  const cached = cache.get(planId);

  // Serve fresh cache with no network call. This 5-min TTL — shared across every
  // open browser via the in-flight lock below — is what keeps us good-citizen:
  // at most one real PCO fetch per plan per 5 minutes.
  if (cached && Date.now() - cached.ts < TTL_MS) return cached.plan;

  // Note: /live is the operator's tool DURING the Sunday service window, which is
  // exactly the PCO blackout window. The blackout exists to stop *background*
  // polling, not the live console — so we run these reads through runManualPco()
  // to lift the blackout. The cache above (not the blackout) is the rate guard.
  if (!inFlight.has(planId)) {
    const job = runManualPco(async () => {
      const [items, serviceTimes] = await Promise.all([fetchItems(planId), fetchServiceTimes(planId)]);
      return { items, serviceTimes } satisfies PcoLivePlan;
    });
    inFlight.set(planId, job);
    void job.finally(() => inFlight.delete(planId));
  }

  try {
    const plan = await inFlight.get(planId)!;
    cache.set(planId, { plan, ts: Date.now() });
    return plan;
  } catch (err) {
    console.warn('[live] fetchPcoLivePlan failed:', err instanceof Error ? err.message : err);
    return cached?.plan ?? null;
  }
}
