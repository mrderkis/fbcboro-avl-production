/**
 * Everything the production-meeting board knows that did NOT come from its own
 * Planning Center sync.
 *
 * All of it is read off disk from files other parts of the app already maintain:
 *
 *   live-runtime.json    what actually happened last Sunday (the Live operator)
 *   matrix-snapshot.json rosters / declines / blockouts (written by the Matrix)
 *   matrix-archive.json  the same, retained for plans the Matrix has dropped
 *   data-pool.json       this week's roster + song leaders
 *   song-history.json    song titles seen by past syncs of this board
 *   production-meeting.prev.json   the snapshot from before the last SYNC
 *
 * Nothing here calls PCO. That is the whole point: the board gets richer without
 * spending a single call, and this runs on every page load so the numbers stay
 * current as the Live operator and the Matrix keep writing.
 */

import { readFile, writeFile, mkdir } from 'fs/promises';
import path from 'path';
import type { ArchivedPlan, LiveRuntime } from '@/lib/live/runtimeStore';
import type { DashboardPlan } from '@/app/actions/matrix';
import { readArchivedPlans } from '@/lib/matrixArchive';
import type { MeetingItem, MeetingPlan, ProductionMeetingData } from '@/app/actions/production-meeting';

const DATA_DIR = path.join(process.cwd(), 'src', 'data');
const RUNTIME_PATH = path.join(DATA_DIR, 'live-runtime.json');
const MATRIX_SNAPSHOT_PATH = path.join(DATA_DIR, 'matrix-snapshot.json');
const DATA_POOL_PATH = path.join(DATA_DIR, 'data-pool.json');
const SONG_HISTORY_PATH = path.join(DATA_DIR, 'song-history.json');

export const PREV_SNAPSHOT_PATH = path.join(DATA_DIR, 'production-meeting.prev.json');

// ─── Shapes of the files we borrow ────────────────────────────────────────────

export interface MatrixSnapshot {
  /** When the Matrix last refreshed — how stale the roster below is. */
  writtenAt: string;
  plans: DashboardPlan[];
}

interface PoolMember {
  name: string;
  nickname?: string;
  team?: string;
  position?: string;
  micAssignment?: string | null;
  status?: string;
}

interface DataPool {
  planId?: string;
  lastSynced?: string;
  vocalists?: PoolMember[];
  band?: PoolMember[];
  songAssignments?: { song: string; leader: string; role?: string }[];
}

interface SongHistory {
  /** normalised song title → every plan it has been seen on. */
  songs: Record<string, { title: string; plays: { planId: string; date: string }[] }>;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/** Song titles compare loosely — PCO capitalisation drifts week to week. */
function songKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

// ─── What actually happened ───────────────────────────────────────────────────

/**
 * Real per-item durations for one archived plan, averaged across the services
 * that ran it.
 *
 * An item's actual length is the gap to whatever ran next, which means the order
 * comes from the timestamps rather than from the plan — if the operator jumped
 * around, the clock still tells the truth.
 *
 * The recorded end of a service is NOT trusted blindly. Operators forget to
 * press End: one real 8:15 service in this data carries an end stamp from just
 * after the 11:00, which would have handed its closing item a 172-minute
 * "actual" and the service a 232-minute total. So the end only counts when it
 * lands within half an hour of the last item, and the service total is the sum
 * of the gaps that were actually measured rather than a wall-clock span.
 */
const MAX_ITEM_SEC = 75 * 60;
const MAX_TRAILING_SEC = 30 * 60;

function actualsFor(plan: ArchivedPlan): { perItem: Map<string, number>; total: number | null } {
  const sums = new Map<string, { total: number; runs: number }>();
  const serviceTotals: number[] = [];

  for (const run of Object.values(plan.runs ?? {})) {
    const started = Object.entries(run.actualStarts ?? {})
      .map(([id, iso]) => ({ id, at: Date.parse(iso) }))
      .filter((s) => Number.isFinite(s.at))
      .sort((a, b) => a.at - b.at);
    if (!started.length) continue;

    const endedAt = run.endedAtIso ? Date.parse(run.endedAtIso) : NaN;
    let runTotal = 0;

    const add = (id: string, secs: number) => {
      const cur = sums.get(id) ?? { total: 0, runs: 0 };
      sums.set(id, { total: cur.total + secs, runs: cur.runs + 1 });
      runTotal += secs;
    };

    for (let i = 0; i + 1 < started.length; i++) {
      const secs = Math.round((started[i + 1].at - started[i].at) / 1000);
      // A zero or absurd gap is a mis-tap the operator corrected.
      if (secs > 0 && secs <= MAX_ITEM_SEC) add(started[i].id, secs);
    }

    const last = started[started.length - 1];
    if (Number.isFinite(endedAt)) {
      const secs = Math.round((endedAt - last.at) / 1000);
      if (secs > 0 && secs <= MAX_TRAILING_SEC) add(last.id, secs);
    }

    if (runTotal > 0) serviceTotals.push(runTotal);
  }

  const perItem = new Map<string, number>();
  for (const [id, { total, runs }] of sums) perItem.set(id, Math.round(total / runs));

  const total = serviceTotals.length
    ? Math.round(serviceTotals.reduce((a, b) => a + b, 0) / serviceTotals.length)
    : null;

  return { perItem, total };
}

// ─── Song history ─────────────────────────────────────────────────────────────

/**
 * Record every song on the board, so that in a few weeks this file can answer
 * "when did we last do this one?" without ever asking PCO. Called on SYNC only.
 */
export async function recordSongHistory(data: ProductionMeetingData): Promise<void> {
  const history = (await readJson<SongHistory>(SONG_HISTORY_PATH)) ?? { songs: {} };

  for (const plan of data.plans) {
    if (!plan.exists || !plan.id || !plan.dates) continue;
    for (const item of plan.items) {
      if (item.type !== 'song' || !item.title) continue;
      const key = songKey(item.title);
      const entry = (history.songs[key] ??= { title: item.title, plays: [] });
      entry.title = item.title;   // keep the newest spelling
      if (!entry.plays.some((p) => p.planId === plan.id)) {
        entry.plays.push({ planId: plan.id, date: plan.dates });
      }
    }
  }

  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(SONG_HISTORY_PATH, `${JSON.stringify(history, null, 2)}\n`, 'utf-8');
}

/** The most recent OTHER plan a song has appeared on, per title. */
function lastPlayedIndex(history: SongHistory | null): Map<string, { planId: string; date: string }[]> {
  const out = new Map<string, { planId: string; date: string }[]>();
  for (const [key, entry] of Object.entries(history?.songs ?? {})) {
    out.set(
      key,
      [...entry.plays].sort((a, b) => Date.parse(b.date) - Date.parse(a.date)),
    );
  }
  return out;
}

// ─── Enrichment ───────────────────────────────────────────────────────────────

export async function enrichMeetingData(
  data: ProductionMeetingData,
): Promise<ProductionMeetingData> {
  const [runtime, matrix, archive, pool, history, prev] = await Promise.all([
    readJson<LiveRuntime>(RUNTIME_PATH),
    readJson<MatrixSnapshot>(MATRIX_SNAPSHOT_PATH),
    readArchivedPlans().catch(() => ({} as Record<string, DashboardPlan>)),
    readJson<DataPool>(DATA_POOL_PATH),
    readJson<SongHistory>(SONG_HISTORY_PATH),
    readJson<ProductionMeetingData>(PREV_SNAPSHOT_PATH),
  ]);

  const played = lastPlayedIndex(history);

  // Song leaders. The Matrix resolves PCO's own item assignments, so it wins;
  // data-pool only covers the current week and is the fallback.
  const poolLeaders = new Map<string, string>();
  for (const a of pool?.songAssignments ?? []) {
    if (a.song && a.leader) poolLeaders.set(songKey(a.song), a.leader);
  }

  // Everything a previous sync knew, for the "changed since" flags.
  const prevItemIds = new Set<string>();
  const prevTitles = new Map<string, string[]>();   // planId → titles
  for (const p of prev?.plans ?? []) {
    for (const i of p.items) prevItemIds.add(i.id);
    prevTitles.set(p.id, p.items.filter((i) => i.type !== 'header').map((i) => i.title));
  }
  const prevSyncedAt = prev?.fetchedAt ? Date.parse(prev.fetchedAt) : NaN;

  const plans: MeetingPlan[] = data.plans.map((plan) => {
    const archived = plan.id ? runtime?.plans?.[plan.id] : undefined;
    const { perItem, total } = archived ? actualsFor(archived) : { perItem: new Map(), total: null };

    // The Matrix mirror only holds plans it is currently displaying, and it
    // drops a plan at 1pm on its service day — so the "Last Week" column never
    // finds itself there and used to render an empty team panel. The archive
    // kept the roster the Matrix already fetched, so fall back to it. Same data,
    // no extra PCO call.
    const matrixPlan: DashboardPlan | undefined =
      matrix?.plans?.find((m) => m.id === plan.id) ?? (plan.id ? archive[plan.id] : undefined);
    const matrixLeaders = new Map<string, { leader: string; role?: string; extra?: string }>();
    for (const mi of matrixPlan?.items ?? []) {
      if (mi.songLeader || mi.additionalSeatingLeader) {
        matrixLeaders.set(songKey(mi.title ?? ''), {
          leader: mi.songLeader ?? '',
          role: mi.songLeaderRole,
          extra: mi.additionalSeatingLeader,
        });
      }
    }
    // Only this week's pool applies, and only when it is the same plan.
    const poolApplies = !!pool?.planId && pool.planId === plan.id;

    const items: MeetingItem[] = plan.items.map((item) => {
      const key = songKey(item.title);
      const fromMatrix = matrixLeaders.get(key);
      const leader = fromMatrix?.leader || (poolApplies ? poolLeaders.get(key) ?? '' : '');

      const plays = item.type === 'song' ? played.get(key) ?? [] : [];
      const lastPlayed = plays.find((p) => p.planId !== plan.id)?.date ?? '';

      // "New" only means anything once there IS a previous sync to compare to.
      const isNew = !!prev && !prevItemIds.has(item.id);
      const editedAt = item.updatedAt ? Date.parse(item.updatedAt) : NaN;
      const edited =
        !isNew && Number.isFinite(prevSyncedAt) && Number.isFinite(editedAt) && editedAt > prevSyncedAt;

      return {
        ...item,
        leader,
        leaderRole: fromMatrix?.role ?? '',
        additionalSeatingLeader: fromMatrix?.extra ?? '',
        actualSec: perItem.get(item.id) ?? null,
        lastPlayed,
        isNew,
        edited,
      };
    });

    const gone = (prevTitles.get(plan.id) ?? []).filter(
      (t) => !plan.items.some((i) => i.title === t),
    );

    return {
      ...plan,
      items,
      actualTotalSec: total,
      removedTitles: prev ? [...new Set(gone)] : [],
      teams: matrixPlan?.teams ?? null,
      declined: matrixPlan?.declined ?? [],
      blockouts: matrixPlan?.blockouts ?? [],
    };
  });

  return {
    ...data,
    plans,
    teamsSyncedAt: matrix?.writtenAt ?? '',
    poolSyncedAt: pool?.lastSynced ?? '',
    comparedTo: prev?.fetchedAt ?? '',
  };
}
