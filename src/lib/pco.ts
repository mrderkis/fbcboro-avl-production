import { writeFile } from 'fs/promises';
import path from 'path';
import * as pcoSync from './pcoSyncService';
import * as pcoLogger from './pcoApiLogger';
import { withPcoSlot } from './pcoConcurrency';
import { assertPcoAllowed, shouldSuppressPco } from './pcoBlackout';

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
  id: string;
  name: string;
  nickname?: string;
  team: 'Vocalists' | 'Band';
  position: string;
  micAssignment: string | null;
  status: string;
}

export interface SongAssignment {
  song: string;
  leader: string;
  role: string;
}

export interface DataPool {
  planId: string;
  planTitle: string;
  planDate: string;
  lastSynced: string;
  vocalists: DataPoolMember[];
  band: DataPoolMember[];
  songAssignments: SongAssignment[];
}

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
const CACHE_TTL_MS = 60_000;
const MAX_RETRIES = 6;
const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

  // Step 2: Paginate through all non-declined team members. We drop the
  // `?include=person` parameter — nicknames are now served from
  // pcoSyncService's local cache (seeded once + kept live via webhooks).
  const allMembers: PcoTeamMemberResource[] = [];
  const teamNames = new Map<string, string>();

  let nextEndpoint: string | null =
    `/plans/${planId}/team_members?include=team&filter=not_declined&per_page=100`;

  while (nextEndpoint) {
    const resp: PcoTeamMembersResponse = await pcoFetch<PcoTeamMembersResponse>(nextEndpoint);

    for (const item of resp.included) {
      if (item.type === 'Team') {
        teamNames.set(item.id, (item as PcoTeamResource).attributes.name);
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

  for (const member of allMembers) {
    const teamId = member.relationships.team.data?.id;
    if (!teamId) continue;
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
      name: member.attributes.name,
      nickname: pcoSync.getPersonById(personId)?.nickname ?? undefined,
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

  // Step 4: Fetch plan items and extract <Name - Role> song leader tags (non-fatal)
  const songAssignments: SongAssignment[] = [];
  try {
    let itemsEndpoint: string | null =
      `/service_types/${serviceTypeId}/plans/${planId}/items?order=sequence&per_page=100`;

    while (itemsEndpoint) {
      const resp: PcoPlanItemsResponse = await pcoFetch<PcoPlanItemsResponse>(itemsEndpoint);
      for (const item of resp.data) {
        if (item.attributes.item_type !== 'song') continue;
        const desc = item.attributes.description ?? '';
        const match = /<([^>]+)>/.exec(desc);
        if (!match) continue;
        const content = match[1].trim();
        const dashIdx = content.indexOf(' - ');
        if (dashIdx === -1) continue;
        const leader = content.slice(0, dashIdx).trim();
        const role = content.slice(dashIdx + 3).trim();
        if (leader && role) {
          songAssignments.push({
            song: item.attributes.title ?? 'Untitled',
            leader,
            role,
          });
        }
      }
      itemsEndpoint = resp.links?.next
        ? resp.links.next.replace(PCO_BASE, '')
        : null;
    }
  } catch {
    // Non-fatal — song assignments will be empty if items fetch fails
  }

  return {
    planId,
    planTitle,
    planDate,
    lastSynced: new Date().toISOString(),
    vocalists,
    band,
    songAssignments,
  };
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

/**
 * Persist a DataPool snapshot to src/data/data-pool.json.
 */
export async function writeDataPool(data: DataPool): Promise<void> {
  await writeFile(DATA_POOL_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Fetch from PCO and immediately write the result to data-pool.json.
 */
export async function syncPCOToDataPool(): Promise<DataPool> {
  clearPcoCache();
  const data = await fetchPCOPlan();
  await writeDataPool(data);
  return data;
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
}

interface PcoPlanItemsResponse {
  data: PcoPlanItemResource[];
  links?: { next?: string | null };
}

// In-process TTL cache for plan items. The scheduled PCO sync calls this every
// interval (via checkSceneAutoAdvance), which keeps the cache warm — so the
// /stage-plot page render hits cache instead of doing a fresh HTTP roundtrip
// to PCO on every navigation.
const PLAN_ITEMS_TTL_MS = 5 * 60 * 1000;
const planItemsCache    = new Map<string, { items: PcoPlanItem[]; ts: number }>();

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
