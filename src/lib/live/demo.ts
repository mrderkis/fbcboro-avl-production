import type { LivePlan, PlanItem, ServiceRun } from './types';

/**
 * Build a self-contained DEMO LivePlan for previewing /live and /live/show
 * without a real PCO plan or live service. Service times are anchored relative
 * to `nowMs` so the pre-service countdown reads sensibly the moment it loads.
 *
 * Demo mode (see LiveClient `demo` prop) keeps all state LOCAL — it never
 * persists or broadcasts — so clicking Start/Next/Skip/End just drives the
 * on-screen layout for testing and resets on reload.
 */
export function buildDemoPlan(nowMs: number): LivePlan {
  const planData: PlanItem[] = [
    { id: 'd-pre',      title: 'Pre-Service',                       allottedSecs: 0,    itemType: 'header' },
    { id: 'd-count',    title: 'Countdown / Pre-Roll',             allottedSecs: 300,  itemType: 'item',  note: 'Roll the pre-service loop video' },
    { id: 'd-welcome',  title: 'Welcome & Call to Worship',        allottedSecs: 180,  itemType: 'item',  leader: 'Pastor Dave' },
    { id: 'd-worship',  title: 'Worship',                          allottedSecs: 0,    itemType: 'header' },
    { id: 'd-song1',    title: 'Build My Life',                    allottedSecs: 360,  itemType: 'song',  leader: 'Jeff Brazell' },
    { id: 'd-song2',    title: 'Great Are You Lord',               allottedSecs: 300,  itemType: 'song',  leader: 'Christy' },
    { id: 'd-announce', title: 'Announcements',                    allottedSecs: 240,  itemType: 'item',  leader: 'Wendy', note: 'Fall kickoff + baptism signup' },
    { id: 'd-give',     title: 'Giving',                           allottedSecs: 180,  itemType: 'item' },
    { id: 'd-msg',      title: 'Message — Judgment vs. Judgmentalism', allottedSecs: 1800, itemType: 'item', leader: 'Dr. John' },
    { id: 'd-response', title: 'Response / Prayer',                allottedSecs: 420,  itemType: 'item' },
    { id: 'd-send',     title: 'Benediction & Send-Off',           allottedSecs: 120,  itemType: 'item' },
  ];
  const itemIds = planData.map(p => p.id);
  const iso = (ms: number) => new Date(ms).toISOString();
  const mkRun = (id: string, label: string, startMs: number): ServiceRun => ({
    id,
    label,
    scheduledStartIso: iso(startMs),
    itemIds,
    actualStarts: {},
    skippedIds: [],
  });

  const MIN = 60_000;
  return {
    version: 1,
    title: 'DEMO Service',
    planId: 'demo',
    planData,
    runs: {
      'demo-0815': mkRun('demo-0815', '8:15 AM',  nowMs + 1 * MIN),
      'demo-0930': mkRun('demo-0930', '9:30 AM',  nowMs + 75 * MIN),
      'demo-1100': mkRun('demo-1100', '11:00 AM', nowMs + 165 * MIN),
    },
  };
}
