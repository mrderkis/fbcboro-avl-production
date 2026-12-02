'use server';

import { promises as fs } from 'fs';
import path from 'path';
import * as pcoLogger from '@/lib/pcoApiLogger';
import { withPcoSlot } from '@/lib/pcoConcurrency';
import { assertPcoAllowed, shouldSuppressPco, runManualPco } from '@/lib/pcoBlackout';
import {
  parseSongLeaderTag,
  parseAdditionalSeatingTag,
  readPoolSongAssignments,
  songKey,
  ADDITIONAL_SEATING_TEAM_ID,
} from '@/lib/pco';
import type { SongAssignment } from '@/lib/pco';
import { archiveMatrixPlans } from '@/lib/matrixArchive';

// ─── Interfaces ───────────────────────────────────────────────────────────────

export interface TeamMember {
  id: string;
  name: string;
  position: string;
  status: 'C' | 'U' | 'D';
  notificationsSent: boolean;
}

export interface PlanItem {
  id: string;
  title: string;
  type: string;
  /**
   * Who leads this item in the main room. PCO's official ItemAssignment when
   * one exists (a full name), otherwise the name from the `<Name - Role>` tag.
   * Never has the role appended.
   */
  songLeader?: string;
  /** "Lead", "Solo", … — only present when the assignment carried a role. */
  songLeaderRole?: string;
  /** Who leads the same item in the Additional Seating room, when named. */
  additionalSeatingLeader?: string;
}

export interface TeamCategory {
  id: string;
  name: string;
  members: TeamMember[];
  isEmpty: boolean;
}

export interface DashboardPlan {
  id: string;
  date: string;
  startTime: string | null;
  title: string;
  series: string;
  isComplete: boolean;
  items: PlanItem[];
  declined: TeamMember[];
  blockouts?: string[];
  teams: {
    vocalists: TeamCategory;
    rhythm: TeamCategory;
    tech: TeamCategory;
    orchestra: TeamCategory;
    safety: TeamCategory;
    additionalSeating: TeamCategory;
  };
}

export interface SpecialPlanItem {
  title: string;
  type: string;
}

export interface SpecialPlan {
  id: number;
  label: string;
  exists: boolean;
  date: string;
  items: SpecialPlanItem[];
}

// ─── Raw PCO Interfaces ───────────────────────────────────────────────────────

interface PCORawResponse<T, I = unknown> {
  data: T[];
  included?: I[];
}

interface PCORawPlan {
  id: string;
  attributes: {
    dates: string | null;
    sort_date: string;
    title: string | null;
    series_title: string | null;
  };
  relationships: { plan_times: { data: { id: string; type: string }[] } };
}

interface PCORawPlanTime {
  id: string;
  type: 'PlanTime';
  attributes: { starts_at: string; time_type: string };
}

interface PCORawItem {
  id: string;
  attributes: {
    title: string | null;
    item_type: string | null;
    description?: string | null;
  };
  relationships?: {
    item_assignments?: { data?: { id: string; type: string }[] };
  };
}

interface PCORawTeamMember {
  id: string;
  attributes: {
    status: 'C' | 'U' | 'D';
    team_position_name: string | null;
    name: string | null;
    prepare_notification: boolean;
  };
  relationships: {
    team?: { data?: { id: string } | null } | null;
    person?: { data?: { id: string } | null } | null;
  };
}

interface PCOBlockout {
  id: string;
  attributes: {
    starts_at: string;
    ends_at: string;
    group_identifier: string | null;
    reason: string | null;
  };
}

interface FormattedBlockout {
  id: string;
  personId: string;
  name: string;
  startsAt: string;
  endsAt: string;
  groupId: string | null;
}

interface PCORawPerson {
  id: string;
  type?: string;
  attributes?: {
    name?: string | null;
    full_name?: string | null;
    first_name?: string | null;
    last_name?: string | null;
  };
}

interface PCOIncludedItem {
  id: string;
  type: string;
  attributes?: {
    name?: string | null;
    first_name?: string | null;
    last_name?: string | null;
  };
  relationships?: {
    assignable?: { data?: { id: string; type: string } | null };
  };
}

// ─── Constants ────────────────────────────────────────────────────────────────

const PCO_BASE = 'https://api.planningcenteronline.com/services/v2';
const SERVICE_TYPE_ID = '22562';
const TARGET_TEAMS = {
  vocalists: '6390329',
  rhythm: '2464005',
  tech: '71878',
  orchestra: '71876',
  safety: '4026892',
  additionalSeating: ADDITIONAL_SEATING_TEAM_ID,
};
// Specials column, top to bottom. The label rides along with the id so the
// display never has to guess which card is which by position.
const SPECIAL_SERVICES = [
  { id: 415926, label: 'Choir Rehearsal' },
  { id: 1464487, label: 'Student Choir' },
  { id: 1278826, label: 'Kids Praise' },
  { id: 1400166, label: 'Boro Community Choir' },
];
const IGNORED_SLOTS_PATH = path.join(process.cwd(), 'ignored-slots.json');

/**
 * Where each successful Matrix build is mirrored to disk.
 *
 * The rosters, declines and blockouts here cost dozens of PCO calls to build,
 * and the Matrix displays already pay for them once a minute. Writing the result
 * out means other pages — the production-meeting board — can show the same
 * information for free, without ever triggering a build of their own. Nothing
 * reads this file to decide whether to call PCO; it is a mirror, not a cache.
 */
const MATRIX_SNAPSHOT_PATH = path.join(process.cwd(), 'src', 'data', 'matrix-snapshot.json');

/** Fire-and-forget mirror. A failed write must never fail a Matrix render. */
async function mirrorMatrixSnapshot(plans: DashboardPlan[]): Promise<void> {
  try {
    const payload = { writtenAt: new Date().toISOString(), plans };
    await fs.mkdir(path.dirname(MATRIX_SNAPSHOT_PATH), { recursive: true });
    await fs.writeFile(MATRIX_SNAPSHOT_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  } catch { /* the Matrix keeps working without its mirror */ }
}
const CACHE_TTL_MS = 60_000;

// ─── Song Leaders ─────────────────────────────────────────────────────────────
// The booth displays (micboard, monitor 1/2) read their leaders out of
// data-pool.json's `songAssignments`. The Matrix reads the same file for the
// plan the pool currently holds so the two can never name different people for
// the same song; the other weeks in view aren't in the pool, so they fall back
// to PCO's own item assignments and the `<Name - Role>` tag on the items
// already fetched here — no extra PCO calls either way.

// ─── Local PCO Fetch ──────────────────────────────────────────────────────────
// Handles 429 rate limits and network drops with exponential backoff.

async function pcoFetch(
  url: string,
  options: RequestInit = {},
  retries = 3
): Promise<Response> {
  // Only log the original entry (3 retries means first call); avoid double-counting on retry.
  assertPcoAllowed();
  if (retries === 3) pcoLogger.recordCall(url);
  try {
    const res = await withPcoSlot(() => fetch(url, options));
    if (res.status === 429 && retries > 0) {
      const retryAfter = res.headers.get('Retry-After');
      const wait = retryAfter ? parseInt(retryAfter, 10) : 20;
      pcoLogger.record429(wait);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return pcoFetch(url, options, retries - 1);
    }
    if (!res.ok && res.status !== 429) {
      pcoLogger.recordError(`${res.status} ${url.replace(/\?.*$/, '').slice(-60)}`);
    }
    return res;
  } catch (err) {
    if (retries > 0) {
      const backoff = (4 - retries) * 2000;
      await new Promise((r) => setTimeout(r, backoff));
      return pcoFetch(url, options, retries - 1);
    }
    pcoLogger.recordError(`network: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`);
    throw err;
  }
}

// ─── Server-Side Cache ────────────────────────────────────────────────────────
// One set of PCO calls per minute regardless of how many browser tabs are open.

interface MatrixCacheStore {
  data: Map<number, DashboardPlan[]>;
  expiresAt: Map<number, number>;
  lock: Map<number, Promise<DashboardPlan[]>>;
  specialData: SpecialPlan[] | null;
  specialExpiresAt: number;
  specialLock: Promise<SpecialPlan[]> | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __PCO_MATRIX_CACHE__: MatrixCacheStore | undefined;
}

function getMatrixCache(): MatrixCacheStore {
  if (!globalThis.__PCO_MATRIX_CACHE__) {
    globalThis.__PCO_MATRIX_CACHE__ = {
      data: new Map(),
      expiresAt: new Map(),
      lock: new Map(),
      specialData: null,
      specialExpiresAt: 0,
      specialLock: null,
    };
  }
  return globalThis.__PCO_MATRIX_CACHE__;
}

// ─── Settings ─────────────────────────────────────────────────────────────────

export async function getIgnoredSettings(): Promise<Record<string, boolean>> {
  try {
    const data = await fs.readFile(IGNORED_SLOTS_PATH, 'utf8');
    return JSON.parse(data) as Record<string, boolean>;
  } catch {
    return {};
  }
}

export async function toggleIgnoredSetting(
  planId: string,
  position: string
): Promise<Record<string, boolean>> {
  const current = await getIgnoredSettings();
  const key = `${planId}-${position}`;
  if (current[key]) delete current[key];
  else current[key] = true;
  await fs.writeFile(IGNORED_SLOTS_PATH, JSON.stringify(current, null, 2));
  return current;
}

// ─── Core Plan Builder ────────────────────────────────────────────────────────

async function buildMatrixPlans(count: number): Promise<DashboardPlan[]> {
  const appId = process.env.PCO_APP_ID;
  const secret = process.env.PCO_SECRET;
  if (!appId || !secret) throw new Error('Missing PCO credentials');

  const authHeader = `Basic ${Buffer.from(`${appId}:${secret}`).toString('base64')}`;
  const headers: Record<string, string> = { Authorization: authHeader };

  // Fetch extra plans so we have room to filter expired ones
  const fetchCount = count + 2;
  const plansRes = await pcoFetch(
    `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans?filter=future&per_page=${fetchCount}&include=plan_times`,
    { headers }
  );
  if (!plansRes.ok) throw new Error(`PCO plans fetch failed: ${plansRes.status}`);

  const plansData = (await plansRes.json()) as PCORawResponse<PCORawPlan, PCORawPlanTime>;
  const includedTimes = plansData.included || [];

  // Filter plans that haven't expired (treat 1pm on service day as expiry)
  const now = Date.now();
  const validPlans = plansData.data
    .filter((plan) => {
      const pDate = new Date(plan.attributes.sort_date);
      const expiry = new Date(
        pDate.getFullYear(), pDate.getMonth(), pDate.getDate(), 13, 0, 0
      ).getTime();
      return now < expiry;
    })
    .slice(0, count);

  const allPersonIds = new Set<string>();
  const personMap = new Map<string, string>();

  // PHASE 1: Master roster fetch — collect all known people per team (sequential)
  for (const teamId of Object.values(TARGET_TEAMS)) {
    try {
      const res = await pcoFetch(
        `${PCO_BASE}/teams/${teamId}/people?per_page=100`,
        { headers }
      );
      if (res.ok) {
        const json = (await res.json()) as { data: PCORawPerson[] };
        for (const person of json.data || []) {
          if (!person?.id) continue;
          const name =
            person.attributes?.name ||
            person.attributes?.full_name ||
            `${person.attributes?.first_name || ''} ${person.attributes?.last_name || ''}`.trim() ||
            'Unknown';
          allPersonIds.add(person.id);
          personMap.set(person.id, name);
        }
      }
    } catch {
      // Non-fatal — missing roster data for one team won't crash the whole fetch
    }
  }

  // PHASE 2: Per-plan detail fetch (sequential to protect router socket limits)
  type PlanCache = {
    plan: PCORawPlan;
    teamData: PCORawResponse<PCORawTeamMember>;
    itemsData: PCORawResponse<PCORawItem, PCOIncludedItem>;
  };
  const planDataCache: PlanCache[] = [];

  for (const plan of validPlans) {
    const planId = plan.id;
    const teamRes = await pcoFetch(
      `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans/${planId}/team_members?include=team&per_page=100`,
      { headers }
    );
    const itemsRes = await pcoFetch(
      // `item_assignments.assignable` is deliberately NOT included: PCO returns
      // the assignment but never sideloads the Person behind it, so the extra
      // include buys nothing. Assignees resolve against personMap instead.
      `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans/${planId}/items?per_page=100&include=item_assignments`,
      { headers }
    );

    const teamData = (await teamRes.json()) as PCORawResponse<PCORawTeamMember>;
    const itemsData = (await itemsRes.json()) as PCORawResponse<PCORawItem, PCOIncludedItem>;

    for (const member of teamData.data) {
      const pid = member.relationships?.person?.data?.id;
      if (pid) {
        allPersonIds.add(pid);
        if (!personMap.has(pid) || personMap.get(pid) === 'Unknown') {
          personMap.set(pid, member.attributes.name || 'Unknown');
        }
      }
    }
    planDataCache.push({ plan, teamData, itemsData });
  }

  // PHASE 3: Blockout fetch — chunked to avoid TCP bottlenecks
  const allBlockouts: FormattedBlockout[] = [];
  const uniqueIds = Array.from(allPersonIds);
  const CHUNK_SIZE = 5;

  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const results = await Promise.all(
      chunk.map(async (personId) => {
        try {
          const res = await pcoFetch(
            `${PCO_BASE}/people/${personId}/blockouts?filter=future`,
            { headers }
          );
          if (!res.ok) return [];
          const json = (await res.json()) as { data: PCOBlockout[] };
          return (json.data || []).map((b) => ({
            id: b.id,
            personId,
            name: personMap.get(personId) || 'Unknown',
            startsAt: b.attributes.starts_at,
            endsAt: b.attributes.ends_at,
            groupId: b.attributes.group_identifier,
          }));
        } catch {
          return [];
        }
      })
    );
    results.forEach((r) => allBlockouts.push(...r));
  }

  // PHASE 4: Assemble dashboard plans
  const dashboardPlans: DashboardPlan[] = [];

  const poolSongs = await readPoolSongAssignments();
  const poolLeaderBySong = new Map<string, SongAssignment>(
    (poolSongs?.songAssignments ?? []).map((sa) => [songKey(sa.song), sa])
  );

  for (const { plan, teamData, itemsData } of planDataCache) {
    const pDateStr = plan.attributes.sort_date.split('T')[0];
    const planTime = new Date(`${pDateStr}T00:00:00Z`).getTime();

    const serviceTimes = includedTimes
      .filter(
        (i) => i.type === 'PlanTime' && i.attributes.time_type === 'service'
      )
      .filter((i) =>
        plan.relationships.plan_times.data.some((ptr) => ptr.id === i.id)
      )
      .sort(
        (a, b) =>
          new Date(a.attributes.starts_at).getTime() -
          new Date(b.attributes.starts_at).getTime()
      );

    const startTime =
      serviceTimes.length > 0 ? serviceTimes[0].attributes.starts_at : null;

    // Index this plan's item assignments, and note which of the plan's people
    // are on the Additional Seating team — an assignment pointing at one of them
    // names the overflow room's leader, not the main room's.
    const assignmentsMap = new Map<string, PCOIncludedItem>();
    for (const inc of itemsData.included || []) {
      if (inc.type === 'ItemAssignment') assignmentsMap.set(inc.id, inc);
    }

    const seatingPeople = new Set<string>();
    for (const member of teamData.data) {
      const pid = member.relationships?.person?.data?.id;
      if (pid && member.relationships?.team?.data?.id === TARGET_TEAMS.additionalSeating) {
        seatingPeople.add(pid);
      }
    }

    const isPoolPlan = !!poolSongs && poolSongs.planId === plan.id;

    const planItems: PlanItem[] = itemsData.data
      .map((item: PCORawItem) => {
        // PCO's own assignments come first — that is the official record of who
        // leads an item. Each is classified by the room its assignee serves.
        let songLeader: string | undefined;
        let songLeaderRole: string | undefined;
        let additionalSeatingLeader: string | undefined;

        for (const ref of item.relationships?.item_assignments?.data ?? []) {
          const assignable = assignmentsMap.get(ref.id)?.relationships?.assignable?.data;
          if (!assignable) continue;
          const name = personMap.get(assignable.id);
          if (!name || name === 'Unknown') continue;
          if (seatingPeople.has(assignable.id)) {
            additionalSeatingLeader ??= name;
          } else {
            songLeader ??= name;
          }
        }

        if (item.attributes.item_type === 'song') {
          // The `<Name - Role>` tag carries the role PCO has no field for, and
          // still names the leader on plans nobody has assigned yet. Read from
          // data-pool.json for the plan the pool holds, the item itself
          // otherwise, so the booth and the Matrix can never disagree.
          const tagged =
            (isPoolPlan
              ? poolLeaderBySong.get(songKey(item.attributes.title || ''))
              : undefined) ?? parseSongLeaderTag(item.attributes.description);

          if (tagged) {
            songLeader ??= tagged.leader;
            songLeaderRole = tagged.role || undefined;
          }

          additionalSeatingLeader ??=
            (isPoolPlan
              ? poolLeaderBySong.get(songKey(item.attributes.title || ''))?.additionalSeating
              : undefined
            )?.leader ?? parseAdditionalSeatingTag(item.attributes.description)?.leader;
        }

        return {
          id: item.id,
          title: item.attributes.title || 'Untitled',
          type: item.attributes.item_type || 'item',
          songLeader,
          songLeaderRole,
          additionalSeatingLeader,
        };
      })
      .filter((i) => i.type !== 'header');

    const teams = {
      vocalists: {
        id: TARGET_TEAMS.vocalists, name: 'Vocalists',
        members: [] as TeamMember[], isEmpty: true,
      },
      rhythm: {
        id: TARGET_TEAMS.rhythm, name: 'Rhythm',
        members: [] as TeamMember[], isEmpty: true,
      },
      tech: {
        id: TARGET_TEAMS.tech, name: 'Tech',
        members: [] as TeamMember[], isEmpty: true,
      },
      orchestra: {
        id: TARGET_TEAMS.orchestra, name: 'Orchestra',
        members: [] as TeamMember[], isEmpty: true,
      },
      safety: {
        id: TARGET_TEAMS.safety, name: 'Safety',
        members: [] as TeamMember[], isEmpty: true,
      },
      additionalSeating: {
        id: TARGET_TEAMS.additionalSeating, name: 'Additional Seating',
        members: [] as TeamMember[], isEmpty: true,
      },
    };

    const declined: TeamMember[] = [];
    let hasUnconfirmed = false;
    let safetyCounter = 1;

    for (const member of teamData.data) {
      const teamId = member.relationships?.team?.data?.id;
      const status = member.attributes.status;
      const memberObj: TeamMember = {
        id: member.id,
        name: member.attributes.name || 'Unknown',
        position: member.attributes.team_position_name || 'Unassigned',
        status,
        notificationsSent: member.attributes.prepare_notification === false,
      };

      if (status === 'D') {
        declined.push(memberObj);
      } else {
        if (status === 'U') hasUnconfirmed = true;
        if (teamId === TARGET_TEAMS.vocalists)
          teams.vocalists.members.push(memberObj);
        else if (teamId === TARGET_TEAMS.rhythm)
          teams.rhythm.members.push(memberObj);
        else if (teamId === TARGET_TEAMS.tech)
          teams.tech.members.push(memberObj);
        else if (teamId === TARGET_TEAMS.orchestra)
          teams.orchestra.members.push(memberObj);
        else if (teamId === TARGET_TEAMS.safety) {
          memberObj.position = `S${safetyCounter++}`;
          teams.safety.members.push(memberObj);
        } else if (teamId === TARGET_TEAMS.additionalSeating) {
          teams.additionalSeating.members.push(memberObj);
        }
      }
    }

    for (const k of Object.keys(teams) as Array<keyof typeof teams>) {
      teams[k].isEmpty = teams[k].members.length === 0;
    }

    // Collect blockout names for this plan's date
    const uniqueBlockoutNames = new Set<string>();
    const seenGroups = new Set<string>();

    for (const block of allBlockouts) {
      const bStart = new Date(`${block.startsAt.split('T')[0]}T00:00:00Z`).getTime();
      const bEnd = new Date(`${block.endsAt.split('T')[0]}T00:00:00Z`).getTime();
      if (planTime >= bStart && planTime <= bEnd) {
        if (block.groupId && seenGroups.has(block.groupId)) continue;
        uniqueBlockoutNames.add(block.name);
        if (block.groupId) seenGroups.add(block.groupId);
      }
    }

    dashboardPlans.push({
      id: plan.id,
      date: plan.attributes.dates || 'TBD',
      startTime,
      title: plan.attributes.title || 'Regular Service',
      series: plan.attributes.series_title || '',
      isComplete: !hasUnconfirmed,
      items: planItems,
      declined,
      blockouts: Array.from(uniqueBlockoutNames).sort(),
      teams,
    });
  }

  return dashboardPlans;
}

// ─── Public Server Actions ────────────────────────────────────────────────────

export async function fetchMatrixPlans(count: number): Promise<DashboardPlan[]> {
  const cache = getMatrixCache();
  const now = Date.now();

  const cached = cache.data.get(count);
  const expiresAt = cache.expiresAt.get(count) ?? 0;
  if (cached && now < expiresAt) return cached;

  // Sunday quiet window — serve stale cache without calling PCO. But on a COLD
  // cache (e.g. server restarted mid-service) we have nothing to show, so allow a
  // one-time real load through the blackout via runManualPco. The cache + lock
  // below make this a single fetch; the 60s TTL then serves everyone from cache,
  // so we never poll PCO through the service. (Mirrors fetchPcoLivePlan.)
  if (shouldSuppressPco() && cached) return cached;

  const existing = cache.lock.get(count);
  if (existing) return existing;

  const promise = runManualPco(() => buildMatrixPlans(count))
    .then((data) => {
      cache.data.set(count, data);
      cache.expiresAt.set(count, Date.now() + CACHE_TTL_MS);
      cache.lock.delete(count);
      // Mirror to disk for pages that want this data but must not pay for it.
      void mirrorMatrixSnapshot(data);
      // Keep a copy of each plan past its service day. PCO is only ever asked
      // for future plans, so without this the roster for a Sunday is lost the
      // moment it ends — see /matrix/last-week.
      void archiveMatrixPlans(data);
      return data;
    })
    .catch((err: unknown) => {
      cache.lock.delete(count);
      throw err;
    });

  cache.lock.set(count, promise);
  return promise;
}

export async function fetchSpecialPlans(): Promise<SpecialPlan[]> {
  const cache = getMatrixCache();
  const now = Date.now();

  if (cache.specialData && now < cache.specialExpiresAt) return cache.specialData;
  if (cache.specialLock) return cache.specialLock;

  // Sunday quiet window — serve stale cache without calling PCO. Cold cache
  // during the service still gets a one-time real load (see fetchMatrixPlans).
  if (shouldSuppressPco() && cache.specialData) return cache.specialData;

  const appId = process.env.PCO_APP_ID;
  const secret = process.env.PCO_SECRET;
  const headers = {
    Authorization: `Basic ${Buffer.from(`${appId}:${secret}`).toString('base64')}`,
  };

  cache.specialLock = runManualPco(() => Promise.all(
    SPECIAL_SERVICES.map(async ({ id, label }) => {
      try {
        const planRes = await pcoFetch(
          `${PCO_BASE}/service_types/${id}/plans?filter=future&per_page=1`,
          { headers }
        );
        const planData = await planRes.json();
        if (!planData.data?.length) {
          return { id, label, exists: false, date: 'NO PLAN', items: [] };
        }

        const plan = planData.data[0];
        const itemsRes = await pcoFetch(
          `${PCO_BASE}/service_types/${id}/plans/${plan.id}/items?per_page=100`,
          { headers }
        );
        const itemsData = await itemsRes.json();

        return {
          id,
          label,
          date: new Date(plan.attributes.sort_date).toLocaleDateString('en-US', {
            month: 'numeric',
            day: 'numeric',
          }),
          items: (itemsData.data || []).map((i: PCORawItem) => ({
            title: i.attributes?.title || 'Untitled',
            type: i.attributes?.item_type || 'item',
          })),
          exists: true,
        };
      } catch {
        return { id, label, exists: false, date: 'ERROR', items: [] };
      }
    })
  )).then((data) => {
    cache.specialData = data;
    cache.specialExpiresAt = Date.now() + CACHE_TTL_MS;
    cache.specialLock = null;
    return data;
  }).catch((err: unknown) => {
    cache.specialLock = null;
    throw err;
  });

  return cache.specialLock;
}
