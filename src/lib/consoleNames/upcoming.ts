/**
 * Upcoming events the console-names page can prepare input lists for.
 *
 *   Worship Center weeks  matrix-snapshot.json + matrix-archive.json — the
 *                         Matrix already fetches upcoming plans with their
 *                         rosters and mirrors them to disk. The snapshot holds
 *                         only what the last display asked for (2–4 weeks), so
 *                         the archive, which keeps every plan the Matrix has
 *                         seen, fills in the rest. No PCO calls here.
 *   Special Events        special-events.json — the "Special Events" service
 *                         type's future plans, plus the vocal / band roster of
 *                         each one not hidden on the page. Nothing else in the
 *                         app reads that service type, so refreshSpecialEvents()
 *                         makes one PCO request for the list and one per
 *                         needed event, called only from the hourly
 *                         console-names job (server.ts). The page only reads
 *                         the file.
 */

import { readFile, rename, writeFile } from 'fs/promises';
import path from 'path';
import { pcoFetch, type DataPool, type DataPoolMember } from '../pco';
import { DATA_POOL_PATH } from '../dataPoolFile';
import { BAND_ROLE_PATTERNS } from '../googleSheetSync';
import { eventKey, type UpcomingEvent } from './model';
import { readHiddenEvents } from './store';

const SNAPSHOT_PATH = path.join(process.cwd(), 'src', 'data', 'matrix-snapshot.json');
const ARCHIVE_PATH = path.join(process.cwd(), 'src', 'data', 'matrix-archive.json');
const PEOPLE_PATH = path.join(process.cwd(), 'src', 'data', 'people.json');
export const SPECIAL_EVENTS_PATH = path.join(process.cwd(), 'src', 'data', 'special-events.json');

const SPECIAL_EVENTS_SERVICE_TYPE = '169698';
/** How far ahead worship weeks and Special Events are listed. */
export const SPECIAL_HORIZON_DAYS = 42;
/** An event stays listed until this long after it starts (so it shows on the day). */
const GRACE_MS = 12 * 3600_000;

// ─── Files ────────────────────────────────────────────────────────────────────

interface SnapMember { name: string; position: string; status: string }
interface SnapPlan {
  id: string;
  date: string;
  startTime?: string;
  title: string;
  declined?: SnapMember[];
  teams?: Record<string, { members?: SnapMember[] }>;
}

/** Someone on a Special Event's roster in a vocal (RFn) or band position. */
interface RosterEntry { name: string; personId?: string; nickname?: string; position: string; status: string }

interface SpecialEventsFile {
  fetchedAt: string;
  events: { planId: string; title: string; date: string; roster?: RosterEntry[] }[];
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/** Every Worship Center plan on disk, snapshot copies over archived ones. */
async function worshipPlans(): Promise<{ plans: SnapPlan[]; asOf?: string }> {
  const [snap, archive] = await Promise.all([
    readJson<{ writtenAt?: string; plans?: SnapPlan[] }>(SNAPSHOT_PATH),
    readJson<{ plans?: Record<string, SnapPlan> }>(ARCHIVE_PATH),
  ]);
  const byId = new Map<string, SnapPlan>();
  for (const p of Object.values(archive?.plans ?? {})) byId.set(String(p.id), p);
  for (const p of snap?.plans ?? []) byId.set(String(p.id), p);
  return { plans: [...byId.values()], asOf: snap?.writtenAt };
}

const planStart = (p: SnapPlan): string =>
  p.startTime ?? (Number.isNaN(Date.parse(p.date)) ? '' : new Date(p.date).toISOString());

// ─── The list ─────────────────────────────────────────────────────────────────

export interface UpcomingInfo {
  events: UpcomingEvent[];
  /** When the Matrix last wrote its snapshot (upcoming worship weeks). */
  worshipAsOf?: string;
  /** When Special Events were last fetched; absent until the first hourly run. */
  specialAsOf?: string;
  /** The service This week's names belong to (data-pool's plan), for its tab label. */
  thisWeek?: { title: string; date: string };
}

/** Upcoming worship weeks (after this week) and Special Events, by date. Disk only. */
export async function readUpcomingEvents(now = Date.now()): Promise<UpcomingInfo> {
  const [worship, special, pool, hiddenKeys] = await Promise.all([
    worshipPlans(),
    readJson<SpecialEventsFile>(SPECIAL_EVENTS_PATH),
    readJson<Pick<DataPool, 'planId' | 'planTitle' | 'planDate'>>(DATA_POOL_PATH),
    readHiddenEvents(),
  ]);
  const hidden = new Set(hiddenKeys);
  const events: UpcomingEvent[] = [];

  const horizon = now + SPECIAL_HORIZON_DAYS * 86400_000;
  for (const p of worship.plans) {
    const date = planStart(p);
    if (!date || String(p.id) === String(pool?.planId)) continue; // this week is the live list
    const t = Date.parse(date);
    if (t < now - GRACE_MS || t > horizon) continue;
    const title = p.title.replace(/^\s*-\s*/, '').trim();
    events.push({ key: eventKey('worship', String(p.id)), kind: 'worship', planId: String(p.id), title: title || 'Worship Center', date });
  }

  for (const e of special?.events ?? []) {
    const t = Date.parse(e.date);
    if (t < now - GRACE_MS || t > horizon) continue;
    events.push({ key: eventKey('special', e.planId), kind: 'special', planId: e.planId, title: e.title, date: e.date });
  }

  for (const e of events) if (hidden.has(e.key)) e.hidden = true;
  events.sort((a, b) => a.date.localeCompare(b.date));
  const thisWeek = pool?.planDate
    ? { title: (pool.planTitle ?? '').replace(/^\s*-\s*/, '').trim() || 'Worship Center', date: pool.planDate }
    : undefined;
  return { events, worshipAsOf: worship.asOf, specialAsOf: special?.fetchedAt, thisWeek };
}

// ─── Special Events (PCO, hourly) ─────────────────────────────────────────────

interface RawPlan { id: string; attributes: { title: string | null; dates: string | null; sort_date: string } }
interface RawTeamMember {
  attributes: { name: string; status: string; team_position_name: string | null };
  relationships: { person?: { data: { id: string } | null } };
}
interface RawPerson { type: string; id: string; attributes: { nickname?: string | null } }

/** Positions the console names care about: RF vocal mics and the band roles. */
const RF_POS = /^RF\s*\d{1,2}\b/i;
const isConsolePosition = (pos: string): boolean =>
  RF_POS.test(pos) || Object.values(BAND_ROLE_PATTERNS).some((re) => re.test(pos));

async function fetchRoster(planId: string): Promise<RosterEntry[]> {
  const res = await pcoFetch<{ data: RawTeamMember[]; included?: RawPerson[] }>(
    `/service_types/${SPECIAL_EVENTS_SERVICE_TYPE}/plans/${planId}/team_members?include=person&per_page=100`,
  );
  const nick = new Map<string, string>();
  for (const p of res.included ?? []) {
    if (p.type === 'Person' && p.attributes.nickname?.trim()) nick.set(p.id, p.attributes.nickname.trim());
  }
  return (res.data ?? [])
    .map((m) => {
      const personId = m.relationships.person?.data?.id;
      return {
        name: m.attributes.name,
        personId,
        nickname: personId ? nick.get(personId) : undefined,
        position: (m.attributes.team_position_name ?? '').trim(),
        status: m.attributes.status,
      };
    })
    .filter((m) => isConsolePosition(m.position));
}

/**
 * Future Special Events, with the roster of each one in the next
 * SPECIAL_HORIZON_DAYS that isn't hidden on the page. A roster that fails to
 * load keeps the last one fetched.
 */
export async function refreshSpecialEvents(): Promise<number> {
  const [res, prev, hiddenKeys] = await Promise.all([
    pcoFetch<{ data: RawPlan[] }>(
      `/service_types/${SPECIAL_EVENTS_SERVICE_TYPE}/plans?filter=future&order=sort_date&per_page=25`,
    ),
    readJson<SpecialEventsFile>(SPECIAL_EVENTS_PATH),
    readHiddenEvents(),
  ]);
  const hidden = new Set(hiddenKeys);
  const horizon = Date.now() + SPECIAL_HORIZON_DAYS * 86400_000;
  const events: SpecialEventsFile['events'] = [];
  for (const p of res.data ?? []) {
    const e: SpecialEventsFile['events'][number] = {
      planId: p.id,
      title: p.attributes.title?.trim() || p.attributes.dates || 'Special Event',
      date: p.attributes.sort_date,
    };
    if (Date.parse(e.date) <= horizon && !hidden.has(eventKey('special', p.id))) {
      try {
        e.roster = await fetchRoster(p.id); // one at a time — gentle on the rate limit
      } catch {
        e.roster = prev?.events.find((x) => x.planId === p.id)?.roster;
      }
    }
    events.push(e);
  }
  const file: SpecialEventsFile = { fetchedAt: new Date().toISOString(), events };
  const tmp = `${SPECIAL_EVENTS_PATH}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(file, null, 2), 'utf-8');
  await rename(tmp, SPECIAL_EVENTS_PATH);
  return file.events.length;
}

// ─── An upcoming event as a data pool ─────────────────────────────────────────

const RF = /\bRF\s*(\d{1,2})\b/i;
const status = (s: string): string => ({ confirmed: 'C', unconfirmed: 'U', declined: 'D' }[s.toLowerCase()] ?? s);

type Who = { name: string; personId?: string; nickname?: string; position: string; status: string };

/** Nickname / person id by name, from people.json — for rosters that lack them. */
async function peopleByName(): Promise<Map<string, { id: string; nickname: string | null }>> {
  const people = (await readJson<{ people?: { id: string; name: string; firstName: string | null; lastName: string | null; nickname: string | null }[] }>(PEOPLE_PATH))?.people ?? [];
  const byName = new Map<string, { id: string; nickname: string | null }>();
  for (const p of people) {
    byName.set(p.name.toLowerCase(), p);
    if (p.firstName && p.lastName) byName.set(`${p.firstName} ${p.lastName}`.toLowerCase(), p);
  }
  return byName;
}

function toPool(planId: string, title: string, date: string, vocalists: Who[], band: Who[], byName: Awaited<ReturnType<typeof peopleByName>>): DataPool {
  const member = (m: Who, team: DataPoolMember['team']): DataPoolMember => {
    const person = byName.get(m.name.toLowerCase());
    const rf = RF.exec(m.position);
    const n = rf ? parseInt(rf[1], 10) : 0;
    return {
      id: '',
      personId: m.personId ?? person?.id,
      name: m.name,
      nickname: m.nickname ?? person?.nickname ?? undefined,
      team,
      position: m.position,
      micAssignment: n >= 1 && n <= 12 ? `RF${n}` : null,
      status: status(m.status),
    };
  };
  return {
    planId, planTitle: title, planDate: date, lastSynced: '',
    vocalists: vocalists.map((m) => member(m, 'Vocalists')),
    band: band.map((m) => member(m, 'Band')),
    songAssignments: [],
  };
}

export interface EventPool { pool: DataPool; declined: { name: string; position: string; status: string }[] }

/**
 * An upcoming event's roster in the shape computeWorshipCenterNames() reads:
 * a Worship Center week from the Matrix snapshot / archive, or a Special Event
 * from special-events.json. Null when its roster isn't on disk.
 */
export async function poolForEvent(kind: UpcomingEvent['kind'], planId: string): Promise<EventPool | null> {
  if (kind === 'generic') return null; // no PCO plan behind it
  const byName = await peopleByName();
  if (kind === 'special') {
    const e = (await readJson<SpecialEventsFile>(SPECIAL_EVENTS_PATH))?.events.find((x) => x.planId === planId);
    if (!e?.roster) return null;
    const live = e.roster.filter((m) => status(m.status) !== 'D');
    return {
      pool: toPool(planId, e.title, e.date, live.filter((m) => RF_POS.test(m.position)), live.filter((m) => !RF_POS.test(m.position)), byName),
      declined: e.roster.filter((m) => status(m.status) === 'D').map((m) => ({ ...m, status: 'D' })),
    };
  }
  const plan = (await worshipPlans()).plans.find((p) => String(p.id) === String(planId));
  if (!plan) return null;
  return {
    pool: toPool(String(plan.id), plan.title, planStart(plan),
      plan.teams?.vocalists?.members ?? [], plan.teams?.rhythm?.members ?? [], byName),
    declined: plan.declined ?? [],
  };
}
