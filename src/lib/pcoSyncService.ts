/**
 * PCO People Sync Engine — local in-memory cache of PCO People records.
 *
 * Eliminates the need for `?include=person` on Services API team_member calls
 * by maintaining a persistent RAM cache of all people, seeded from
 * `/people/v2/people` and kept live via PCO webhooks.
 *
 * Architecture:
 *   - Seed: paginate full People API on first run, write to people.json
 *   - Load: subsequent boots read people.json into RAM (instant)
 *   - Feed: webhooks patch RAM cache; disk writes are debounced 2s
 *   - Lookup: getPersonById() reads from RAM only — never disk
 */

import { writeFile, readFile, mkdir } from 'fs/promises';
import { createHmac, timingSafeEqual } from 'crypto';
import path from 'path';
import * as pcoLogger from './pcoApiLogger';
import { withPcoSlot } from './pcoConcurrency';
import { shouldSuppressPco, runManualPco } from './pcoBlackout';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CachedPerson {
  id: string;
  name: string;
  firstName: string | null;
  lastName: string | null;
  nickname: string | null;
  avatar: string | null;
  status: string | null;
}

interface PcoPersonAttributes {
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  nickname?: string | null;
  avatar?: string | null;
  status?: string | null;
}

export interface PcoPersonResource {
  id: string;
  type: string;
  attributes: PcoPersonAttributes;
}

interface PcoPeopleResponse {
  data: PcoPersonResource[];
  links?: { next?: string | null };
  meta?: { total_count?: number };
}

interface PeopleFile {
  lastUpdated: string;
  count: number;
  people: CachedPerson[];
}

// ─── Constants ────────────────────────────────────────────────────────────────

const PCO_PEOPLE_BASE = 'https://api.planningcenteronline.com/people/v2';
const PEOPLE_FILE_PATH = path.join(process.cwd(), 'src', 'data', 'people.json');
const PAGE_SIZE = 100;
const PAGE_DELAY_MS = 250; // be polite to PCO's leaky bucket
const DEBOUNCE_MS = 2000;

// ─── Global Singleton Store ───────────────────────────────────────────────────
// Use globalThis to survive Next.js HMR and share with both the custom server
// and Next.js route handlers running in the same Node process.

interface PcoPeopleStore {
  cache: Map<string, CachedPerson>;
  saveTimer: NodeJS.Timeout | null;
  initialized: boolean;
  initPromise: Promise<void> | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __PCO_PEOPLE__: PcoPeopleStore | undefined;
}

function getStore(): PcoPeopleStore {
  if (!globalThis.__PCO_PEOPLE__) {
    globalThis.__PCO_PEOPLE__ = {
      cache: new Map(),
      saveTimer: null,
      initialized: false,
      initPromise: null,
    };
  }
  return globalThis.__PCO_PEOPLE__;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toCached(person: PcoPersonResource): CachedPerson {
  const a = person.attributes ?? {};
  const composed = `${a.first_name ?? ''} ${a.last_name ?? ''}`.trim();
  const name = (a.name && a.name.trim()) || composed || 'Unknown';
  return {
    id: person.id,
    name,
    firstName: a.first_name ?? null,
    lastName: a.last_name ?? null,
    nickname: a.nickname ?? null,
    avatar: a.avatar ?? null,
    status: a.status ?? null,
  };
}

async function getCredentials(): Promise<string> {
  const appId = process.env.PCO_APP_ID;
  const secret = process.env.PCO_SECRET;
  if (appId && secret) return Buffer.from(`${appId}:${secret}`).toString('base64');

  const { readSettings } = await import('./settings');
  const s = await readSettings();
  if (s.pcoAppId && s.pcoSecret) return Buffer.from(`${s.pcoAppId}:${s.pcoSecret}`).toString('base64');

  throw new Error('PCO credentials not configured');
}

// ─── Disk I/O ─────────────────────────────────────────────────────────────────

async function loadFromDisk(): Promise<CachedPerson[] | null> {
  try {
    const raw = await readFile(PEOPLE_FILE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as PeopleFile;
    return Array.isArray(parsed.people) ? parsed.people : null;
  } catch {
    return null;
  }
}

async function writeToDisk(): Promise<void> {
  const store = getStore();
  const people = Array.from(store.cache.values());
  const payload: PeopleFile = {
    lastUpdated: new Date().toISOString(),
    count: people.length,
    people,
  };
  await mkdir(path.dirname(PEOPLE_FILE_PATH), { recursive: true });
  await writeFile(PEOPLE_FILE_PATH, JSON.stringify(payload, null, 2), 'utf-8');
}

function scheduleDebouncedSave(): void {
  const store = getStore();
  if (store.saveTimer) clearTimeout(store.saveTimer);
  store.saveTimer = setTimeout(() => {
    store.saveTimer = null;
    writeToDisk().catch((err) => {
      console.error(
        '[pcoSync] disk write failed:',
        err instanceof Error ? err.message : err,
      );
    });
  }, DEBOUNCE_MS);
}

// ─── Seed from PCO ────────────────────────────────────────────────────────────

async function seedFromPco(): Promise<void> {
  // Respect the Sunday quiet window — don't burst the People API mid-service.
  // The existing people.json (if any) keeps lookups working until it lifts.
  if (shouldSuppressPco()) {
    console.log('[pcoSync] seed skipped — Sunday quiet window');
    return;
  }

  console.log('[pcoSync] seeding people cache from PCO …');
  const store = getStore();
  const credentials = await getCredentials();
  const headers = {
    Authorization: `Basic ${credentials}`,
    'Content-Type': 'application/json',
  };

  let endpoint: string | null = `${PCO_PEOPLE_BASE}/people?per_page=${PAGE_SIZE}`;
  let page = 0;

  while (endpoint) {
    // Telemetry: People API pages count against the same PCO app rate budget
    // as the Services API calls, so log them to the PCO sheet too.
    pcoLogger.recordCall(endpoint);
    const url: string = endpoint;
    const res = await withPcoSlot(() => fetch(url, { headers, cache: 'no-store' }));
    if (res.status === 429) {
      const retryAfter = res.headers.get('Retry-After');
      const wait = retryAfter ? parseInt(retryAfter, 10) : 20;
      pcoLogger.record429(wait);
      console.warn(`[pcoSync] seed 429 at page ${page} — waiting ${wait}s`);
      await sleep(wait * 1000);
      continue; // retry the same page
    }
    if (!res.ok) {
      pcoLogger.recordError(`people ${res.status} (seed page ${page})`);
      console.error(`[pcoSync] seed failed at page ${page}: HTTP ${res.status}`);
      break;
    }
    const json = (await res.json()) as PcoPeopleResponse;
    for (const p of json.data ?? []) {
      store.cache.set(p.id, toCached(p));
    }
    page++;
    endpoint = json.links?.next ?? null;
    if (endpoint) await sleep(PAGE_DELAY_MS);
  }

  console.log(`[pcoSync] seed complete — ${store.cache.size} people cached`);
  await writeToDisk();
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Idempotent initializer — loads from people.json if present, otherwise
 * triggers a full seed from PCO. Safe to call multiple times; concurrent
 * callers share the same promise.
 */
export async function initialize(): Promise<void> {
  const store = getStore();
  if (store.initialized) return;
  if (store.initPromise) return store.initPromise;

  store.initPromise = (async () => {
    const cached = await loadFromDisk();
    if (cached && cached.length > 0) {
      store.cache.clear();
      for (const p of cached) store.cache.set(p.id, p);
      store.initialized = true;
      console.log(`[pcoSync] loaded ${cached.length} people from people.json`);
      return;
    }
    try {
      await seedFromPco();
    } catch (err) {
      console.error(
        '[pcoSync] seed error (cache will be empty until next restart):',
        err instanceof Error ? err.message : err,
      );
    }
    store.initialized = true;
  })();

  return store.initPromise;
}

/**
 * Re-read every person from PCO, replacing the cache and people.json.
 *
 * `initialize()` deliberately never does this: once people.json exists it is
 * loaded and trusted, and webhooks are what keep it current. When webhooks are
 * not arriving — a box PCO can't reach, a subscription that lapsed — the cache
 * silently freezes at whatever it was seeded with, and stale nicknames turn up
 * on the mic board and in the Google Sheet with nothing to explain them.
 *
 * This is the manual way out. It costs one People API page per hundred people,
 * so it is a button, never a timer.
 */
export async function refreshFromPco(): Promise<number> {
  await runManualPco(seedFromPco);
  return getStore().cache.size;
}

export function getPersonById(id: string | null | undefined): CachedPerson | undefined {
  if (!id) return undefined;
  return getStore().cache.get(id);
}

export function upsertPerson(person: PcoPersonResource): void {
  if (!person?.id) return;
  getStore().cache.set(person.id, toCached(person));
  scheduleDebouncedSave();
}

export function removePerson(id: string): void {
  if (!id) return;
  if (getStore().cache.delete(id)) scheduleDebouncedSave();
}

/**
 * Verifies a PCO webhook signature against one or more candidate secrets.
 * Each PCO subscription has its own `authenticity_secret`, and a single
 * delivery is signed with exactly one of them — we accept the request if
 * any candidate verifies, since all listed secrets belong to subscriptions
 * we created.
 *
 * @param rawBody     the raw request body string
 * @param headerValue value of the `X-PCO-Webhooks-Authenticity` header
 * @param secrets     one or more subscription `authenticity_secret`s
 */
export function verifySignature(
  rawBody: string,
  headerValue: string | null | undefined,
  secrets: string | readonly string[],
): boolean {
  if (!headerValue) return false;
  const candidates = (Array.isArray(secrets) ? secrets : [secrets]).filter(Boolean);
  if (candidates.length === 0) return false;

  let headerBuf: Buffer;
  try {
    headerBuf = Buffer.from(headerValue, 'hex');
  } catch {
    return false;
  }

  for (const secret of candidates) {
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    if (expected.length === headerBuf.length && timingSafeEqual(expected, headerBuf)) {
      return true;
    }
  }
  return false;
}

export function getCacheSize(): number {
  return getStore().cache.size;
}

export function isInitialized(): boolean {
  return getStore().initialized;
}
