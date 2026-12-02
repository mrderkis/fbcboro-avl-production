/**
 * Retains Matrix plans after they age out of the live window.
 *
 * SERVER ONLY — imports `fs`.
 *
 * The Matrix only ever asks PCO for `filter=future`, and drops a plan at 1pm on
 * its service day. That means the moment a Sunday is over, who actually served
 * that morning is gone — the rosters, declines and blockouts exist nowhere else
 * on disk (data-pool.json holds only the current plan, live-runtime.json holds
 * items but no people).
 *
 * Rather than spend new PCO calls re-fetching a past plan, this keeps a copy of
 * what the Matrix already paid for. Every mirror write merges the plans in view
 * into an archive keyed by plan id, so the last Sunday still in view on Sunday
 * morning is still on disk on Monday. No PCO traffic is added: this is pure
 * retention of data that was already fetched for the displays.
 */
import { promises as fs } from 'fs';
import path from 'path';
import type { DashboardPlan } from '@/app/actions/matrix';

const ARCHIVE_PATH = path.join(process.cwd(), 'src', 'data', 'matrix-archive.json');

/** How many plans to keep. A couple of months of Sundays is plenty to look back on. */
const MAX_ARCHIVED_PLANS = 12;

export interface ArchivedPlan extends DashboardPlan {
  /** When this copy was last refreshed from a live Matrix fetch. */
  archivedAt: string;
}

interface ArchiveFile {
  plans: Record<string, ArchivedPlan>;
}

/**
 * A plan is "past" once the Matrix would have dropped it — 1pm on its service
 * day, the same expiry buildMatrixPlans uses. Keeping the rule identical means
 * a plan is never both on a live display and offered as last week's.
 */
function isPast(plan: DashboardPlan, now: number): boolean {
  const d = planDate(plan);
  if (!d) return false;
  const expiry = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 13, 0, 0).getTime();
  return now >= expiry;
}

/** `startTime` is exact; `date` ("September 6, 2026") is the fallback. */
function planDate(plan: DashboardPlan): Date | null {
  for (const raw of [plan.startTime, plan.date]) {
    if (!raw) continue;
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

async function readArchive(): Promise<ArchiveFile> {
  try {
    const raw = await fs.readFile(ARCHIVE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as ArchiveFile;
    return parsed?.plans && typeof parsed.plans === 'object' ? parsed : { plans: {} };
  } catch {
    return { plans: {} };
  }
}

/**
 * Fire-and-forget merge of the plans currently in view. Called from the Matrix's
 * existing mirror step, so a failure here must never fail a display render.
 *
 * Plans are overwritten on every pass, which is deliberate: the copy that
 * survives is the last state the Matrix saw, i.e. the final roster for that
 * Sunday rather than whatever it looked like two weeks out.
 */
export async function archiveMatrixPlans(plans: DashboardPlan[]): Promise<void> {
  try {
    if (!plans?.length) return;
    const archive = await readArchive();
    const archivedAt = new Date().toISOString();

    for (const plan of plans) {
      if (!plan?.id) continue;
      archive.plans[plan.id] = { ...plan, archivedAt };
    }

    // Prune oldest-first so the file can't grow without bound.
    const kept = Object.values(archive.plans)
      .sort((a, b) => (planDate(b)?.getTime() ?? 0) - (planDate(a)?.getTime() ?? 0))
      .slice(0, MAX_ARCHIVED_PLANS);

    const next: ArchiveFile = { plans: {} };
    for (const plan of kept) next.plans[plan.id] = plan;

    await fs.mkdir(path.dirname(ARCHIVE_PATH), { recursive: true });
    await fs.writeFile(ARCHIVE_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
  } catch {
    /* the Matrix keeps working without its archive */
  }
}

/** The most recent archived plan whose service day has passed, or null. */
export async function readMostRecentPastPlan(): Promise<ArchivedPlan | null> {
  const archive = await readArchive();
  const now = Date.now();

  const past = Object.values(archive.plans)
    .filter((p) => isPast(p, now))
    .sort((a, b) => (planDate(b)?.getTime() ?? 0) - (planDate(a)?.getTime() ?? 0));

  return past[0] ?? null;
}

/**
 * Every archived plan, keyed by plan id.
 *
 * The production-meeting board reaches for this when the live Matrix mirror has
 * no entry for a plan — which is always the case for its "Last Week" column,
 * since the Matrix only ever holds future plans.
 */
export async function readArchivedPlans(): Promise<Record<string, ArchivedPlan>> {
  return (await readArchive()).plans;
}
