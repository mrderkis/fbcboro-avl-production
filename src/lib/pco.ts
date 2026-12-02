import { readFile, writeFile } from 'fs/promises';
import path from 'path';
import * as pcoSync from './pcoSyncService';
import { retainDataPool } from './dataPoolRetention';
import { DATA_POOL_PATH, withDataPoolLock, writeDataPoolFile } from './dataPoolFile';
import * as pcoLogger from './pcoApiLogger';
import { withPcoSlot } from './pcoConcurrency';
import { assertPcoAllowed, shouldSuppressPco } from './pcoBlackout';
import { parseSongLeaderTags, mergeSongLeaders, type SongLeader } from './songLeaders';

export type { SongLeader } from './songLeaders';
export { parseSongLeaderTags, songLeadersOf } from './songLeaders';

// ─── PCO API Response Types ───────────────────────────────────────────────────

interface PcoTeamMemberAttributes {
  name: string;
  status: string;
  notes: string | null;
  team_position_name: string | null;
  scheduled_notes: string | null;
}

interface PcoRelationshipData {
  data: { id: string; type: string } | null;
}

interface PcoTeamMemberResource {
  id: string;
  type: 'TeamMember';
  attributes: PcoTeamMemberAttributes;
  relationships: {
    team: PcoRelationshipData;
    person: PcoRelationshipData;
  };
}

interface PcoTeamResource {
  id: string;
  type: 'Team';
  attributes: { name: string };
}

interface PcoPersonResource {
  id: string;
  type: 'Person';
  attributes: { nickname: string | null; first_name: string | null; last_name: string | null };
}

type PcoIncluded = PcoTeamResource | PcoPersonResource | { id: string; type: string; attributes: Record<string, unknown> };

interface PcoTeamMembersResponse {
  data: PcoTeamMemberResource[];
  included: PcoIncluded[];
  meta: { total_count: number };
  links?: { next?: string | null };
}

interface PcoPlanAttributes {
  title: string | null;
  sort_date: string | null;
  dates: string | null;
  series_title: string | null;
}

interface PcoPlanResource {
  id: string;
  type: 'Plan';
  attributes: PcoPlanAttributes;
}

interface PcoPlansResponse {
  data: PcoPlanResource[];
}

// ─── Data Pool Types ──────────────────────────────────────────────────────────

export interface DataPoolMember {
  /** PCO TeamMember id — the scheduling row, NOT the person. */
  id: string;
  /**
   * PCO Person id. Different from `id` above, and the only key that works
   * against the people cache — looking a person up by their team-member id
   * silently misses every time.
   */
  personId?: string;
  name: string;
  nickname?: string;
  team: 'Vocalists' | 'Band';
  position: string;
  micAssignment: string | null;
  status: string;
}

export interface SongAssignment {
  song: string;
  /**
   * Who leads the song in the main room. The official PCO ItemAssignment when
   * one exists (a full name, "Jeff Brazell"), otherwise the name written in the
   * description ("Jeff"). Consumers match this against mic cards with
   * leaderMatchesCard, which handles both forms.
   *
   * A song can name more than one person (a duet); this is the FIRST of them,
   * kept so every consumer written before multi-leader support still works.
   * Read `leaders` — or songLeadersOf(sa), which falls back to this pair — when
   * everyone matters.
   */
  leader: string;
  /** Role of `leader` ("Lead", "Solo", "Duet"). Empty when untagged. */
  role: string;
  /**
   * Everyone leading this song in the main room, in the order the description
   * names them. Always contains `leader` first. Absent on pools written before
   * multi-leader support — use songLeadersOf() rather than reading it raw.
   */
  leaders?: SongLeader[];
  /** The Additional Seating room's leader for this song, when one is named. */
  additionalSeating?: AdditionalSeatingLead;
}

export interface AdditionalSeatingLead {
  leader: string;
  /** Anything written after the name, e.g. "Read Scripture during Intro". */
  note?: string;
}

/**
 * Someone scheduled outside the main room's Vocalists/Band — the Additional
 * Seating team, or the College plan. Only what the Google Sheet sync needs.
 */
export interface RosterMember {
  personId?: string;
  name: string;
  nickname?: string;
  position: string;
  status: string;
}

/** The next upcoming College Worship plan's roster. */
export interface CollegePool {
  planId: string;
  planTitle: string;
  planDate: string;
  /** When this roster was actually fetched from PCO. */
  lastSynced: string;
  members: RosterMember[];
}

export interface DataPool {
  planId: string;
  planTitle: string;
  planDate: string;
  lastSynced: string;
  vocalists: DataPoolMember[];
  band: DataPoolMember[];
  /**
   * The Additional Seating team on this same plan. Rides along on the roster
   * request already made for vocalists/band — no extra call. Absent on pools
   * written before it was collected.
   */
  additionalSeating?: RosterMember[];
  /** College Worship roster; absent until its first successful fetch. */
  college?: CollegePool;
  songAssignments: SongAssignment[];
  /**
   * Set by the builder when the plan-items request failed, so an empty
   * songAssignments can be told apart from a plan that genuinely has no song
   * leaders assigned yet. Never persisted — retainDataPool consumes it.
   */
  songAssignmentsFailed?: boolean;
  /**
   * Sections served from the previous sync because this one came back empty,
   * mapped to when that data was last actually fetched from PCO. Absent when
   * everything on this record is fresh.
   */
  retained?: Partial<Record<RetainableKey, string>>;
}

/** The sections retainDataPool will carry forward. */
export type RetainableKey = 'vocalists' | 'band' | 'songAssignments';

// ─── Global In-Memory Cache ───────────────────────────────────────────────────

interface PcoCacheStore {
  data: DataPool | null;
  expiresAt: number;
  lock: Promise<DataPool> | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __PCO_CACHE__: PcoCacheStore | undefined;
}

function getCache(): PcoCacheStore {
  if (!globalThis.__PCO_CACHE__) {
    globalThis.__PCO_CACHE__ = { data: null, expiresAt: 0, lock: null };
  }
  return globalThis.__PCO_CACHE__;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const PCO_BASE = 'https://api.planningcenteronline.com/services/v2';
const SERVICE_TYPE_ID = '22562';
const VOCALIST_TEAM_ID = '6390329';
const BAND_TEAM_ID = '2464005';
/**
 * "Additional Seating Worship" — the overflow room's own worship team. Its
 * members never appear on a booth mic, so an item assignment pointing at one of
 * them names that room's leader rather than the main room's. Exported so the
 * Matrix classifies assignments the same way.
 */
export const ADDITIONAL_SEATING_TEAM_ID = '7184559';
/** "College Worship" — a second service type, with its own plans and team. */
const COLLEGE_SERVICE_TYPE_ID = '840662';
const COLLEGE_TEAM_ID = '3183461';
/**
 * The College roster only feeds the hourly Google Sheet sync, so it is
 * refetched at most this often rather than on every 5-minute sync — two PCO
 * requests per half hour instead of two per sync.
 */
const COLLEGE_REFRESH_MS = 30 * 60 * 1000;
const CACHE_TTL_MS = 60_000;
const MAX_RETRIES = 6;
/** The pool as it stood for the previous plan, kept across a plan rollover. */
const DATA_POOL_PREV_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.prev.json');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The FIRST leader named in a PCO item description — `<Name - Role>` or the
 * `Name: Role` line form (see src/lib/songLeaders.ts, the single parser for
 * both). Kept for the callers that can only show one person; use
 * parseSongLeaderTags for all of them.
 *
 * Returns null when the description names nobody.
 */
export function parseSongLeaderTag(
  description: string | null | undefined,
): { leader: string; role: string } | null {
  const first = parseSongLeaderTags(description)[0];
  return first ? { leader: first.name, role: first.role } : null;
}

/**
 * The Additional Seating room runs its own worship leader, written into the
 * item description under an "Additional Seating:" heading:
 *
 *     <Jeff - Lead>
 *     Scripture: Psalm 100 during Intro
 *
 *     Additional Seating:
 *     Harley lead / Read Scripture during Intro
 *
 * The preferred source is an official ItemAssignment whose assignee is rostered
 * on the Additional Seating team; this parser is the fallback for the plans
 * where that room's leader only exists as a note. Everything after the name is
 * kept verbatim as the note.
 *
 * Returns null when the description names no Additional Seating leader.
 */
export function parseAdditionalSeatingTag(
  description: string | null | undefined,
): AdditionalSeatingLead | null {
  const match = /Additional\s+Seating\s*:\s*([\s\S]*)/i.exec(description ?? '');
  if (!match) return null;

  // The name may sit on the heading line or the line below it — take whichever
  // is the first non-empty line of the remainder.
  const line = match[1].split('\n').map((l) => l.trim()).find(Boolean);
  if (!line) return null;

  const slash    = line.indexOf('/');
  const namePart = (slash === -1 ? line : line.slice(0, slash)).trim();
  const rest     = slash === -1 ? '' : line.slice(slash + 1).trim();

  // "Harley lead" → leader "Harley"; the verb belongs to the note, not the name.
  const verb   = /\s+(lead(s|ing)?|solo|sing(s|ing)?)\b\s*(.*)$/i.exec(namePart);
  const leader = (verb ? namePart.slice(0, verb.index) : namePart).trim();
  if (!leader) return null;

  const trailing = verb?.[4]?.trim();
  const note = [trailing, rest].filter(Boolean).join(' / ') || undefined;
  return note ? { leader, note } : { leader };
}

/**
 * Song leaders as last written to data-pool.json, with the plan they belong to.
 *
 * The booth displays read their leaders out of this file, so every other
 * surface (the Matrix, the Live order of service) reads the same file for the
 * plan the pool currently holds rather than re-deriving leaders from PCO. That
 * is what keeps two screens in the building from naming different people for
 * the same song — and it costs no PCO call. Callers fall back to parsing the
 * item itself for plans the pool does not cover.
 *
 * Returns null when the pool is missing or malformed.
 */
export async function readPoolSongAssignments(): Promise<
  { planId: string; songAssignments: SongAssignment[] } | null
> {
  try {
    const pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf8')) as Partial<DataPool>;
    if (!pool.planId || !Array.isArray(pool.songAssignments)) return null;
    return { planId: pool.planId, songAssignments: pool.songAssignments };
  } catch {
    return null;
  }
}

/** Normalized song title, so pool lookups survive stray casing and whitespace. */
export const songKey = (title: string): string => title.trim().toLowerCase();

async function getCredentials(): Promise<string> {
  // Env vars take precedence (CI / .env.local)
  const appId  = process.env.PCO_APP_ID;
  const secret = process.env.PCO_SECRET;
  if (appId && secret) return Buffer.from(`${appId}:${secret}`).toString('base64');

  // Fall back to settings.json (configured via Admin UI)
  const { readSettings } = await import('./settings');
  const s = await readSettings();
  if (s.pcoAppId && s.pcoSecret) return Buffer.from(`${s.pcoAppId}:${s.pcoSecret}`).toString('base64');

  throw new Error(
    'PCO credentials not configured — set PCO_APP_ID & PCO_SECRET env vars or add them in Admin settings.'
  );
}

// ─── PCO Fetch with Exponential Backoff ───────────────────────────────────────
// Handles: 429 rate limit (20 req/min), ENOTFOUND, UND_ERR_CONNECT_TIMEOUT

export async function pcoFetch<T>(endpoint: string, attempt = 0): Promise<T> {
  // Backstop: suppress any call during the Sunday quiet window (unless manual).
  assertPcoAllowed();
  const credentials = await getCredentials();
  const url = endpoint.startsWith('http') ? endpoint : `${PCO_BASE}${endpoint}`;
  // Telemetry — counts only the initial attempt, not retries, so the sheet
  // reflects logical PCO operations rather than retry storms.
  if (attempt === 0) pcoLogger.recordCall(endpoint);

  let response: Response;
  try {
    response = await withPcoSlot(() => fetch(url, {
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/json',
      },
      cache: 'no-store',
    }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isNetworkError =
      msg.includes('ENOTFOUND') ||
      msg.includes('UND_ERR_CONNECT_TIMEOUT') ||
      msg.includes('ECONNREFUSED') ||
      msg.includes('fetch failed');

    if (isNetworkError && attempt < MAX_RETRIES) {
      const delay = Math.min(1000 * 2 ** attempt, 30_000);
      await sleep(delay);
      return pcoFetch<T>(endpoint, attempt + 1);
    }
    pcoLogger.recordError(`network: ${msg.slice(0, 120)}`);
    throw err;
  }

  // Rate limited — PCO allows 20 requests/minute
  if (response.status === 429) {
    const retryAfter = response.headers.get('Retry-After');
    const retryAfterSec = retryAfter
      ? parseInt(retryAfter, 10)
      : Math.min(3 * 2 ** attempt, 60);
    pcoLogger.record429(retryAfterSec);
    if (attempt >= MAX_RETRIES) {
      pcoLogger.recordError('429 retries exhausted');
      throw new Error('PCO rate limit exceeded after max retries');
    }
    await sleep(retryAfterSec * 1000);
    return pcoFetch<T>(endpoint, attempt + 1);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    pcoLogger.recordError(`${response.status} ${normalizeEndpointForError(endpoint)}`);
    throw new Error(`PCO API ${response.status} on ${url}: ${body}`);
  }

  return response.json() as Promise<T>;
}

function normalizeEndpointForError(ep: string): string {
  return (ep.split('?')[0] ?? '').replace(/\/\d+(?=\/|$)/g, '/:id').slice(0, 60);
}

// ─── RF Assignment Extraction ─────────────────────────────────────────────────
// Scans notes, scheduled_notes, and position names for labels like RF1–RF12

const RF_PATTERN = /\bRF\s*(\d{1,2})\b/i;

function extractRFAssignment(...fields: (string | null | undefined)[]): string | null {
  for (const field of fields) {
    if (!field) continue;
    const match = RF_PATTERN.exec(field);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num >= 1 && num <= 12) return `RF${num}`;
    }
  }
  return null;
}

// ─── Core Fetch Logic ─────────────────────────────────────────────────────────

async function buildDataPool(): Promise<DataPool> {
  // Service type ID: settings > env var > compile-time constant
  const { readSettings } = await import('./settings');
  const s = await readSettings();
  const serviceTypeId = s.serviceTypeId || process.env.PCO_SERVICE_TYPE_ID || SERVICE_TYPE_ID;

  // Step 1: Get the next upcoming plan
  const plansResp = await pcoFetch<PcoPlansResponse>(
    `/service_types/${serviceTypeId}/plans?filter=future&per_page=1&order=sort_date`
  );

  const plan = plansResp.data[0];
  if (!plan) throw new Error('No future plans found in Planning Center');

  const planId = plan.id;
  const planTitle = plan.attributes.title ?? plan.attributes.series_title ?? 'Untitled';
  const planDate = plan.attributes.sort_date ?? plan.attributes.dates ?? '';

  // Step 2: Paginate through all non-declined team members.
  //
  // `person` is back in the include list. It was dropped in favour of
  // pcoSyncService's local cache, but that cache only stays current if PCO's
  // person webhooks reach this machine — and when they don't, it freezes at
  // whatever it was seeded with and silently serves months-old nicknames. A
  // sideload costs no extra request, only a bigger response, so the roster now
  // carries its own nicknames and the cache is the fallback rather than the
  // source of truth.
  const allMembers: PcoTeamMemberResource[] = [];
  const teamNames = new Map<string, string>();
  const nicknames = new Map<string, string>();

  let nextEndpoint: string | null =
    `/plans/${planId}/team_members?include=team,person&filter=not_declined&per_page=100`;

  while (nextEndpoint) {
    const resp: PcoTeamMembersResponse = await pcoFetch<PcoTeamMembersResponse>(nextEndpoint);

    for (const item of resp.included) {
      if (item.type === 'Team') {
        teamNames.set(item.id, (item as PcoTeamResource).attributes.name);
      } else if (item.type === 'Person') {
        const nick = (item as PcoPersonResource).attributes.nickname?.trim();
        if (nick) nicknames.set(item.id, nick);
      }
    }

    allMembers.push(...resp.data);

    // Sequential pagination — avoids opening many TCP sockets simultaneously
    nextEndpoint =
      resp.links?.next
        ? resp.links.next.replace(PCO_BASE, '')
        : null;
  }

  // Step 3: Filter to Vocalists and Band only, map to DataPoolMember
  const vocalists: DataPoolMember[] = [];
  const band: DataPoolMember[] = [];
  const additionalSeating: RosterMember[] = [];

  for (const member of allMembers) {
    const teamId = member.relationships.team.data?.id;
    if (!teamId) continue;
    if (teamId === ADDITIONAL_SEATING_TEAM_ID) {
      additionalSeating.push(toRosterMember(member, nicknames));
      continue;
    }
    if (teamId !== VOCALIST_TEAM_ID && teamId !== BAND_TEAM_ID) continue;

    const team: 'Vocalists' | 'Band' =
      teamId === VOCALIST_TEAM_ID ? 'Vocalists' : 'Band';

    // RF assignment: check notes, scheduled_notes, and position name in order
    const micAssignment = extractRFAssignment(
      member.attributes.notes,
      member.attributes.scheduled_notes,
      member.attributes.team_position_name
    );

    const personId = member.relationships.person.data?.id;
    const mapped: DataPoolMember = {
      id: member.id,
      personId: personId ?? undefined,
      name: member.attributes.name,
      // Straight off this response first; the cache only covers the gap when
      // PCO didn't sideload the person for some reason.
      nickname:
        (personId ? nicknames.get(personId) : undefined) ??
        pcoSync.getPersonById(personId)?.nickname ??
        undefined,
      team,
      position: member.attributes.team_position_name ?? '',
      micAssignment,
      status: member.attributes.status,
    };

    if (teamId === VOCALIST_TEAM_ID) {
      vocalists.push(mapped);
    } else {
      band.push(mapped);
    }
  }

  const byPosition = (a: DataPoolMember, b: DataPoolMember): number =>
    a.position.localeCompare(b.position);

  vocalists.sort(byPosition);
  band.sort(byPosition);

  // Step 4: Song leaders (non-fatal).
  //
  // PCO's own ItemAssignment is the source of truth for WHO leads a song; the
  // leader tags we write into the description (`<Name - Role>`, or a
  // `Name: Role` line per person — see src/lib/songLeaders.ts) supply the role,
  // name the second person on a duet, and still stand in as the leader on plans
  // nobody has assigned in PCO yet.
  // Assignments ride along on this same items request via `include` — no extra
  // call — and assignees are resolved against the roster already fetched above.
  const songAssignments: SongAssignment[] = [];
  // Distinguishes "PCO says no song leaders are assigned yet" from "the items
  // request failed". Both used to leave songAssignments empty and the write
  // path had no way to tell them apart, so a transient failure overwrote a
  // good leader list with nothing. Only the failure is retained.
  let songAssignmentsFailed = false;
  try {
    // personId → { name, teamId } for everyone scheduled on this plan.
    const planPeople = new Map<string, { name: string; teamId: string | null }>();
    for (const member of allMembers) {
      const personId = member.relationships.person.data?.id;
      if (!personId) continue;
      planPeople.set(personId, {
        name:   member.attributes.name,
        teamId: member.relationships.team.data?.id ?? null,
      });
    }

    let itemsEndpoint: string | null =
      `/service_types/${serviceTypeId}/plans/${planId}/items?order=sequence&per_page=100&include=item_assignments`;

    while (itemsEndpoint) {
      const resp: PcoPlanItemsResponse = await pcoFetch<PcoPlanItemsResponse>(itemsEndpoint);

      const assignmentById = new Map<string, PcoItemAssignmentResource>();
      for (const inc of resp.included ?? []) {
        if (inc.type === 'ItemAssignment') {
          assignmentById.set(inc.id, inc as unknown as PcoItemAssignmentResource);
        }
      }

      for (const item of resp.data) {
        if (item.attributes.item_type !== 'song') continue;

        // Split this item's assignments by room: anyone rostered on the
        // Additional Seating team leads that room, everyone else the main one.
        // A song can carry several main-room assignments (a duet), so keep them
        // all, in PCO's own order.
        const mainLeaders: string[] = [];
        let seatingLeader: string | null = null;

        for (const ref of item.relationships?.item_assignments?.data ?? []) {
          const assignable = assignmentById.get(ref.id)?.relationships?.assignable?.data;
          if (assignable?.type !== 'Person') continue;
          const scheduled = planPeople.get(assignable.id);
          // Falls back to the local people cache for an assignee who is not on
          // the plan's roster (a guest, say) — still no outbound call.
          const name = scheduled?.name ?? pcoSync.getPersonById(assignable.id)?.name;
          if (!name) continue;
          if (scheduled?.teamId === ADDITIONAL_SEATING_TEAM_ID) {
            seatingLeader ??= name;
          } else if (!mainLeaders.includes(name)) {
            mainLeaders.push(name);
          }
        }

        const tagged  = parseSongLeaderTags(item.attributes.description);
        const seating = parseAdditionalSeatingTag(item.attributes.description);

        // PCO's assignees keep their full spelling and lead the list; the
        // description supplies each person's role and anyone PCO doesn't name.
        const leaders = mergeSongLeaders(mainLeaders, tagged);
        if (leaders.length === 0) continue;

        const additionalSeating: AdditionalSeatingLead | undefined =
          seatingLeader ? { leader: seatingLeader, ...(seating?.note ? { note: seating.note } : {}) }
          : seating     ? seating
          : undefined;

        songAssignments.push({
          song:    item.attributes.title ?? 'Untitled',
          leader:  leaders[0].name,
          role:    leaders[0].role,
          leaders,
          ...(additionalSeating ? { additionalSeating } : {}),
        });
      }

      itemsEndpoint = resp.links?.next
        ? resp.links.next.replace(PCO_BASE, '')
        : null;
    }
  } catch {
    // Non-fatal to the sync, but the write path must not treat the resulting
    // empty list as fact — see retainDataPool.
    songAssignmentsFailed = true;
  }

  // Step 5: College Worship roster (non-fatal, throttled).
  const college = await buildCollegePool((await readDataPool())?.college);

  return {
    planId,
    planTitle,
    planDate,
    lastSynced: new Date().toISOString(),
    vocalists,
    band,
    additionalSeating,
    ...(college ? { college } : {}),
    songAssignments,
    ...(songAssignmentsFailed ? { songAssignmentsFailed: true } : {}),
  };
}

function toRosterMember(
  member: PcoTeamMemberResource,
  nicknames: Map<string, string>,
): RosterMember {
  const personId = member.relationships.person.data?.id;
  return {
    personId: personId ?? undefined,
    name: member.attributes.name,
    nickname:
      (personId ? nicknames.get(personId) : undefined) ??
      pcoSync.getPersonById(personId)?.nickname ??
      undefined,
    position: member.attributes.team_position_name ?? '',
    status: member.attributes.status,
  };
}

/**
 * The next upcoming College Worship plan's team.
 *
 * Returns `prev` untouched while it is younger than COLLEGE_REFRESH_MS, and
 * also when the fetch fails — a PCO blip must not blank the sheet's College
 * rows. A College plan with nobody scheduled still comes back as an empty
 * roster, which is the truth and is written as such.
 */
async function buildCollegePool(prev: CollegePool | undefined): Promise<CollegePool | undefined> {
  if (prev) {
    const age = Date.now() - new Date(prev.lastSynced).getTime();
    if (Number.isFinite(age) && age >= 0 && age < COLLEGE_REFRESH_MS) return prev;
  }

  try {
    const plansResp = await pcoFetch<PcoPlansResponse>(
      `/service_types/${COLLEGE_SERVICE_TYPE_ID}/plans?filter=future&per_page=1&order=sort_date`
    );
    const plan = plansResp.data[0];
    if (!plan) return prev;

    const members: RosterMember[] = [];
    let nextEndpoint: string | null =
      `/service_types/${COLLEGE_SERVICE_TYPE_ID}/plans/${plan.id}/team_members?include=team,person&filter=not_declined&per_page=100`;

    while (nextEndpoint) {
      const resp: PcoTeamMembersResponse = await pcoFetch<PcoTeamMembersResponse>(nextEndpoint);

      const nicknames = new Map<string, string>();
      for (const item of resp.included) {
        if (item.type !== 'Person') continue;
        const nick = (item as PcoPersonResource).attributes.nickname?.trim();
        if (nick) nicknames.set(item.id, nick);
      }

      for (const member of resp.data) {
        if (member.relationships.team.data?.id !== COLLEGE_TEAM_ID) continue;
        members.push(toRosterMember(member, nicknames));
      }

      nextEndpoint = resp.links?.next ? resp.links.next.replace(PCO_BASE, '') : null;
    }

    return {
      planId: plan.id,
      planTitle: plan.attributes.title ?? plan.attributes.series_title ?? 'Untitled',
      planDate: plan.attributes.sort_date ?? plan.attributes.dates ?? '',
      lastSynced: new Date().toISOString(),
      members,
    };
  } catch {
    return prev;
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Invalidate the in-memory PCO cache — call after updating credentials in
 * settings so the next sync picks up the new auth without a server restart.
 */
export function clearPcoCache(): void {
  const cache = getCache();
  cache.data      = null;
  cache.expiresAt = 0;
  cache.lock      = null;
}

/**
 * Fetch the next future PCO plan and map Vocalists and Band members.
 *
 * Uses a global in-memory cache (60 s TTL) with a Promise-based lock so that
 * if the cache is cold, only one outbound request is made while all other
 * callers wait on the same Promise — preventing cache stampedes.
 */
export async function fetchPCOPlan(): Promise<DataPool> {
  const cache = getCache();
  const now = Date.now();

  if (cache.data && now < cache.expiresAt) {
    return cache.data;
  }

  if (cache.lock) {
    return cache.lock;
  }

  cache.lock = buildDataPool()
    .then((data) => {
      cache.data = data;
      cache.expiresAt = Date.now() + CACHE_TTL_MS;
      cache.lock = null;
      return data;
    })
    .catch((err: unknown) => {
      cache.lock = null;
      throw err;
    });

  return cache.lock;
}

/** The pool as last written, or null if there isn't one yet / it's unreadable. */
async function readDataPool(): Promise<DataPool | null> {
  try {
    const parsed = JSON.parse(await readFile(DATA_POOL_PATH, 'utf8')) as DataPool;
    return parsed?.planId ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Persist a DataPool snapshot to src/data/data-pool.json.
 *
 * Returns what was actually written, which may carry sections forward from the
 * previous sync — callers that broadcast the result (server.ts's `pco:sync`)
 * must send the retained pool, not the raw fetch, or clients see the blank.
 */
export async function writeDataPool(data: DataPool): Promise<DataPool> {
  return withDataPoolLock(async () => {
    const prev = await readDataPool();

    // Before a plan rollover throws the old roster away, keep a copy. Mirrors
    // production-meeting.prev.json.
    if (prev && prev.planId !== data.planId) {
      try {
        await writeFile(DATA_POOL_PREV_PATH, JSON.stringify(prev, null, 2), 'utf-8');
      } catch {
        /* the sync must not fail because the backup couldn't be written */
      }
    }

    const merged = retainDataPool(data, prev);
    await writeDataPoolFile(merged);
    return merged;
  });
}

/**
 * Fetch from PCO and immediately write the result to data-pool.json.
 *
 * Also drops the plan-items cache so the very next fetchPlanItems() call
 * returns the live plan order rather than up-to-5-minute-old items. Without
 * this the item TTL and the sync interval are both 5 minutes and drift against
 * each other, so a reordered plan could take ~10 minutes to reach /monitor2.
 */
export async function syncPCOToDataPool(): Promise<DataPool> {
  clearPcoCache();
  clearPlanItemsCache();
  const data = await fetchPCOPlan();
  // The written pool, not the raw fetch — it may be carrying a section forward.
  return writeDataPool(data);
}

// ─── Plan Items ───────────────────────────────────────────────────────────────

export interface PcoPlanItem {
  id: string;
  title: string;
  sequence: number;
  /** PCO item_type — 'song', 'header', 'item', or 'media'. */
  itemType: 'song' | 'header' | 'item' | 'media';
  /**
   * Title of the most recent 'header' item preceding this one in the plan,
   * or null for items that appear before any header. Used to group the
   * scene picker by section ("Pre-Service", "Worship", "Choir Song", etc).
   */
  header: string | null;
}

interface PcoPlanItemAttributes {
  title: string | null;
  sequence: number | null;
  item_type: string | null;
  description: string | null;
}

interface PcoPlanItemResource {
  id: string;
  type: string;
  attributes: PcoPlanItemAttributes;
  relationships?: {
    item_assignments?: { data?: { id: string; type: string }[] | null };
  };
}

/**
 * PCO's official "who leads this item" record. NOTE: `include=item_assignments`
 * sideloads these, but `include=item_assignments.assignable` does NOT sideload
 * the Person — PCO returns the reference only. Assignee names therefore have to
 * be resolved locally (plan roster, then the people cache), never with a
 * follow-up request.
 */
interface PcoItemAssignmentResource {
  id: string;
  type: 'ItemAssignment';
  attributes?: { assignable_type?: string | null };
  relationships?: {
    assignable?: { data?: { id: string; type: string } | null };
  };
}

interface PcoPlanItemsResponse {
  data: PcoPlanItemResource[];
  included?: ({ id: string; type: string } & Record<string, unknown>)[];
  links?: { next?: string | null };
}

// In-process TTL cache for plan items. The scheduled PCO sync calls this every
// interval (via checkSceneAutoAdvance), which keeps the cache warm — so the
// /stage-plot page render hits cache instead of doing a fresh HTTP roundtrip
// to PCO on every navigation.
const PLAN_ITEMS_TTL_MS = 5 * 60 * 1000;
const planItemsCache    = new Map<string, { items: PcoPlanItem[]; ts: number }>();

/** Drop cached plan items so the next fetch reflects the live plan order. */
export function clearPlanItemsCache(): void {
  planItemsCache.clear();
}

/**
 * Fetch all ordered items for a plan — used by the scene auto-advance logic
 * to log available items and to prime the UI scene-picker.
 */
export async function fetchPlanItems(planId: string): Promise<PcoPlanItem[]> {
  const cached = planItemsCache.get(planId);
  // During the Sunday quiet window serve whatever we last had (or nothing)
  // rather than calling PCO. Manual syncs are not gated here.
  if (shouldSuppressPco()) {
    return cached?.items ?? [];
  }
  if (cached && Date.now() - cached.ts < PLAN_ITEMS_TTL_MS) {
    return cached.items;
  }

  const items: PcoPlanItem[] = [];
  let nextEndpoint: string | null =
    `/plans/${planId}/items?order=sequence&per_page=100`;

  let currentHeader: string | null = null;

  while (nextEndpoint) {
    const resp: PcoPlanItemsResponse = await pcoFetch<PcoPlanItemsResponse>(nextEndpoint);
    for (const item of resp.data) {
      const rawType = (item.attributes.item_type ?? 'item').toLowerCase();
      const itemType: PcoPlanItem['itemType'] =
        rawType === 'song'   ? 'song'
        : rawType === 'header' ? 'header'
        : rawType === 'media'  ? 'media'
        : 'item';

      const title = item.attributes.title ?? '';
      if (itemType === 'header') currentHeader = title;

      items.push({
        id:       item.id,
        title,
        sequence: item.attributes.sequence ?? 0,
        itemType,
        header:   itemType === 'header' ? null : currentHeader,
      });
    }
    nextEndpoint = resp.links?.next
      ? resp.links.next.replace(PCO_BASE, '')
      : null;
  }

  planItemsCache.set(planId, { items, ts: Date.now() });
  return items;
}
