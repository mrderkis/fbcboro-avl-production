/**
 * One-time backfill of the Matrix archive from past PCO plans.
 *
 *   npm run backfill:archive           # last Sunday
 *   npm run backfill:archive -- 4      # the last 4 Sundays
 *
 * WHY THIS IS A SCRIPT AND NOT A FEATURE
 *
 * The Matrix only ever asks PCO for `filter=future`, and lib/matrixArchive.ts
 * retains those plans as they age out — so from now on /matrix/last-week fills
 * itself for free. But a Sunday that already passed before the archive existed
 * is unreachable that way: it is out of the future window and its roster was
 * never written to disk.
 *
 * Recovering one costs PCO calls, so this is a command you run deliberately
 * rather than something a page does on its own. Nothing in the app calls it,
 * and it adds no polling — it is roughly 2 requests per plan, once.
 *
 * Blockouts are deliberately skipped: they are the expensive part of a Matrix
 * build (a request per person) and mean nothing for a date that has already
 * happened. Songs, rosters and declines — what /matrix/last-week actually shows
 * — are all recovered.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { archiveMatrixPlans } from '../src/lib/matrixArchive';
import type { DashboardPlan, TeamMember, PlanItem } from '../src/app/actions/matrix';

// ─── Env ──────────────────────────────────────────────────────────────────────
// Standalone script: Next isn't here to load .env.local for us.

function loadEnv(): void {
  try {
    const raw = readFileSync(path.join(process.cwd(), '.env.local'), 'utf8');
    for (const line of raw.split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const value = m[2].replace(/^['"]|['"]$/g, '');
      if (!process.env[m[1]]) process.env[m[1]] = value;
    }
  } catch {
    /* fall back to whatever is already in the environment */
  }
}

const PCO_BASE = 'https://api.planningcenteronline.com/services/v2';
const SERVICE_TYPE_ID = '22562';

// Same ids the Matrix uses. Kept in sync by hand; a mismatch just means a team
// comes back empty in the archive, never a crash.
const TARGET_TEAMS: Record<string, string> = {
  vocalists: '6390329',
  rhythm: '2464005',
  tech: '71878',
  orchestra: '71876',
  safety: '4026892',
  additionalSeating: '7184559',
};

// ─── PCO ──────────────────────────────────────────────────────────────────────

let authHeader = '';

async function pco<T>(url: string): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { headers: { Authorization: authHeader } });
    if (res.status === 429) {
      const wait = Number(res.headers.get('Retry-After') ?? 3) * 1000;
      console.log(`  rate limited, waiting ${wait / 1000}s…`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    return (await res.json()) as T;
  }
  throw new Error(`gave up after repeated rate limits: ${url}`);
}

interface RawPlan {
  id: string;
  attributes: { dates: string | null; sort_date: string; title: string | null; series_title: string | null };
  relationships: { plan_times: { data: { id: string }[] } };
}
interface RawTime { id: string; type: string; attributes: { starts_at: string; time_type: string } }
interface RawMember {
  id: string;
  attributes: { name: string | null; team_position_name: string | null; status: 'C' | 'U' | 'D'; prepare_notification?: boolean };
  relationships: { team?: { data?: { id: string } | null }; person?: { data?: { id: string } | null } };
}
interface RawItem {
  id: string;
  attributes: { title: string | null; item_type: string | null; description?: string | null };
  relationships?: { item_assignments?: { data?: { id: string }[] } };
}
interface RawAssignment {
  id: string;
  type: string;
  relationships?: { assignable?: { data?: { id: string; type: string } | null } };
}

function emptyTeam(id: string, name: string) {
  return { id, name, members: [] as TeamMember[], isEmpty: true };
}

async function buildPastPlan(plan: RawPlan, times: RawTime[]): Promise<DashboardPlan> {
  const planId = plan.id;

  const membersRes = await pco<{ data: RawMember[] }>(
    `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans/${planId}/team_members?include=team&per_page=100`,
  );
  const itemsRes = await pco<{ data: RawItem[]; included?: RawAssignment[] }>(
    `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans/${planId}/items?per_page=100&include=item_assignments`,
  );

  const teams = {
    vocalists: emptyTeam(TARGET_TEAMS.vocalists, 'Vocalists'),
    rhythm: emptyTeam(TARGET_TEAMS.rhythm, 'Band'),
    tech: emptyTeam(TARGET_TEAMS.tech, 'Tech'),
    orchestra: emptyTeam(TARGET_TEAMS.orchestra, 'Orchestra'),
    safety: emptyTeam(TARGET_TEAMS.safety, 'Safety'),
    additionalSeating: emptyTeam(TARGET_TEAMS.additionalSeating, 'Additional Seating'),
  };

  const declined: TeamMember[] = [];
  const byTeam = new Map(Object.entries(TARGET_TEAMS).map(([k, v]) => [v, k]));
  const personName = new Map<string, string>();
  const personTeam = new Map<string, string>();
  let safetyCounter = 1;
  let hasUnconfirmed = false;

  for (const m of membersRes.data) {
    const teamId = m.relationships?.team?.data?.id;
    const personId = m.relationships?.person?.data?.id;
    const member: TeamMember = {
      id: m.id,
      name: m.attributes.name || 'Unknown',
      position: m.attributes.team_position_name || 'Unassigned',
      status: m.attributes.status,
      notificationsSent: m.attributes.prepare_notification === false,
    };
    if (personId) {
      personName.set(personId, member.name);
      if (teamId) personTeam.set(personId, teamId);
    }

    if (m.attributes.status === 'D') {
      declined.push(member);
      continue;
    }
    if (m.attributes.status === 'U') hasUnconfirmed = true;

    const key = teamId ? byTeam.get(teamId) : undefined;
    if (!key) continue;
    // Safety slots are renumbered S1..Sn, exactly as the Matrix does.
    if (key === 'safety') member.position = `S${safetyCounter++}`;
    teams[key as keyof typeof teams].members.push(member);
  }

  for (const t of Object.values(teams)) t.isEmpty = t.members.length === 0;

  const assignmentById = new Map<string, RawAssignment>();
  for (const inc of itemsRes.included ?? []) {
    if (inc.type === 'ItemAssignment') assignmentById.set(inc.id, inc);
  }

  const items: PlanItem[] = itemsRes.data.map((it) => {
    const item: PlanItem = {
      id: it.id,
      title: it.attributes.title || 'Untitled',
      type: it.attributes.item_type || 'item',
    };
    for (const ref of it.relationships?.item_assignments?.data ?? []) {
      const who = assignmentById.get(ref.id)?.relationships?.assignable?.data;
      if (who?.type !== 'Person') continue;
      const name = personName.get(who.id);
      if (!name) continue;
      if (personTeam.get(who.id) === TARGET_TEAMS.additionalSeating) {
        item.additionalSeatingLeader ??= name;
      } else {
        item.songLeader ??= name;
      }
    }
    return item;
  });

  const startTime =
    times.find((t) => plan.relationships.plan_times.data.some((r) => r.id === t.id))?.attributes
      .starts_at ?? null;

  return {
    id: planId,
    date: plan.attributes.dates || 'TBD',
    startTime,
    title: plan.attributes.title || 'Regular Service',
    series: plan.attributes.series_title || '',
    isComplete: !hasUnconfirmed,
    items,
    declined,
    blockouts: [], // irrelevant for a date that already happened — see header
    teams,
  };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  loadEnv();
  const appId = process.env.PCO_APP_ID;
  const secret = process.env.PCO_SECRET;
  if (!appId || !secret) {
    console.error('Missing PCO_APP_ID / PCO_SECRET (looked in the environment and .env.local).');
    process.exit(1);
  }
  authHeader = `Basic ${Buffer.from(`${appId}:${secret}`).toString('base64')}`;

  const count = Math.max(1, Math.min(12, Number(process.argv[2]) || 1));
  console.log(`Backfilling the ${count} most recent past plan(s)…`);

  const res = await pco<{ data: RawPlan[]; included?: RawTime[] }>(
    `${PCO_BASE}/service_types/${SERVICE_TYPE_ID}/plans?filter=past&per_page=${count}&order=-sort_date&include=plan_times`,
  );
  if (!res.data.length) {
    console.log('PCO returned no past plans.');
    return;
  }

  const times = (res.included ?? []).filter((i) => i.type === 'PlanTime');
  const built: DashboardPlan[] = [];

  for (const plan of res.data) {
    const p = await buildPastPlan(plan, times);
    const served = Object.values(p.teams).reduce((n, t) => n + t.members.length, 0);
    const songs = p.items.filter((i) => i.type === 'song').length;
    console.log(`  ${p.date} — ${served} served, ${songs} songs, ${p.declined.length} declined`);
    built.push(p);
  }

  await archiveMatrixPlans(built);
  console.log(`\nArchived ${built.length} plan(s). /matrix/last-week will now show a roster.`);
}

main().catch((err: unknown) => {
  console.error('Backfill failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
