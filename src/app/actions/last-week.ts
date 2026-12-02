'use server';

/**
 * Last Sunday, in the smallest useful form: what was sung, and who served.
 *
 * Reads only what is already on disk — never PCO. The rosters come out of the
 * Matrix archive (lib/matrixArchive.ts), which retains plans the displays have
 * already fetched. Songs fall back to live-runtime.json, which keeps items for
 * past plans even when no archived roster exists yet.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { readMostRecentPastPlan } from '@/lib/matrixArchive';
import { slotLabel } from '@/lib/positionLabels';
import type { TeamCategory, TeamMember } from '@/app/actions/matrix';

export interface LastWeekSong {
  title: string;
  /** Who led it, when the plan named someone. */
  leader?: string;
}

export interface LastWeekTeam {
  name: string;
  people: { name: string; slot: string }[];
}

export interface LastWeek {
  date: string;
  title: string;
  series: string;
  songs: LastWeekSong[];
  teams: LastWeekTeam[];
  /**
   * False when only the song list could be recovered — the archive has no
   * roster for this plan yet. The page says so rather than implying nobody
   * served.
   */
  hasRoster: boolean;
}

const LIVE_RUNTIME_PATH = path.join(process.cwd(), 'src', 'data', 'live-runtime.json');

/** "September 6, 2026" — the same wording the Matrix cards use. */
function formatDate(value: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** "Hannah Hancock" → "Hannah H." — matches the Matrix roster pills. */
function shortName(raw: string): string {
  const parts = (raw || '').trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : raw;
}

/**
 * Teams in the order they read on the Matrix cards. Empty ones are dropped.
 *
 * Orchestra is deliberately absent: it is the largest team by far (16 of the 50
 * who served on 9/6) and listing it pushed this page past the one-screen size it
 * exists to keep. The Matrix displays leave it off by default for the same
 * reason. It is still archived — only this page's list drops it — so adding the
 * row back here is all it would take.
 */
const TEAM_ORDER: { key: keyof ArchivedTeams; label: string }[] = [
  { key: 'vocalists', label: 'Vocals' },
  { key: 'rhythm', label: 'Band' },
  { key: 'tech', label: 'Tech' },
  { key: 'safety', label: 'Safety' },
  { key: 'additionalSeating', label: "Add'l Seating" },
];

type ArchivedTeams = {
  vocalists: TeamCategory;
  rhythm: TeamCategory;
  tech: TeamCategory;
  orchestra: TeamCategory;
  safety: TeamCategory;
  additionalSeating: TeamCategory;
};

function toTeams(teams: ArchivedTeams): LastWeekTeam[] {
  const out: LastWeekTeam[] = [];

  for (const { key, label } of TEAM_ORDER) {
    const members: TeamMember[] = teams?.[key]?.members ?? [];
    if (!members.length) continue;

    // Declines never reach `members`, so everyone here actually served.
    const people = members
      .map((m) => ({ name: shortName(m.name), slot: slotLabel(m.position) }))
      .sort((a, b) => a.slot.localeCompare(b.slot, undefined, { numeric: true }));

    out.push({ name: label, people });
  }

  return out;
}

// ─── live-runtime.json fallback ───────────────────────────────────────────────

interface RuntimeItem {
  title?: string;
  itemType?: string;
}

interface RuntimePlan {
  planId?: string;
  title?: string;
  date?: string;
  items?: RuntimeItem[];
}

/**
 * Songs for the most recent past plan the live runtime knows about. Used only
 * when the archive has nothing yet — a fresh install, or the first week after
 * this feature shipped, when no Sunday has rolled out of the Matrix window.
 */
async function songsFromRuntime(): Promise<LastWeek | null> {
  try {
    const raw = await fs.readFile(LIVE_RUNTIME_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as { plans?: Record<string, RuntimePlan> };
    const now = Date.now();

    const past = Object.values(parsed?.plans ?? {})
      .filter((p) => {
        const t = p?.date ? new Date(p.date).getTime() : NaN;
        return Number.isFinite(t) && t < now;
      })
      .sort((a, b) => new Date(b.date!).getTime() - new Date(a.date!).getTime());

    const plan = past[0];
    if (!plan) return null;

    const songs = (plan.items ?? [])
      .filter((i) => i?.itemType === 'song' && i.title)
      .map((i) => ({ title: i.title! }));

    return {
      date: formatDate(plan.date ?? null),
      title: plan.title ?? '',
      series: '',
      songs,
      teams: [],
      hasRoster: false,
    };
  } catch {
    return null;
  }
}

// ─── Public action ────────────────────────────────────────────────────────────

export async function getLastWeek(): Promise<LastWeek | null> {
  const plan = await readMostRecentPastPlan();

  if (plan) {
    const songs = (plan.items ?? [])
      .filter((i) => i.type === 'song' && i.title)
      .map((i) => ({ title: i.title, leader: i.songLeader }));

    const teams = toTeams(plan.teams as ArchivedTeams);

    // An archived plan with neither songs nor roster is worse than the runtime
    // fallback, which at least still has the set list.
    if (songs.length || teams.length) {
      return {
        date: plan.date || formatDate(plan.startTime),
        title: plan.title ?? '',
        series: plan.series ?? '',
        songs,
        teams,
        hasRoster: teams.length > 0,
      };
    }
  }

  return songsFromRuntime();
}
