'use client';

import { Fragment, useState, useMemo, useCallback, useTransition } from 'react';
import Link from 'next/link';
import {
  setServiceHiddenAction,
  resetServiceRunAction,
  setItemTimeAction,
} from '@/app/actions/live';
import type { LiveRuntime, ArchivedPlan, ArchivedService } from '@/lib/live/runtimeStore';
import { formatClock, formatDuration } from '@/lib/live/format';

// ─── Time-input helpers (local clock ⇄ ISO) ─────────────────────────────────────

function toTimeInputValue(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Combine the calendar day of `baseMs` with "HH:MM[:SS]" → ISO string. */
function timeValueToIso(baseMs: number, value: string): string | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return null;
  const d = new Date(baseMs);
  d.setHours(Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 0, 0);
  return d.toISOString();
}

// ─── One plan card: Matrix grid (items × service times) ──────────────────────────

function PlanCard({
  plan, isCurrent, busy, onToggleHidden, onReset, onEditTime,
}: {
  plan: ArchivedPlan;
  isCurrent: boolean;
  busy: boolean;
  onToggleHidden: (svcId: string, hidden: boolean) => void;
  onReset: (svc: ArchivedService) => void;
  onEditTime: (svcId: string, itemId: string, iso: string | null, baseMs: number) => void;
}) {
  const services = plan.services;
  const hiddenSet = useMemo(() => new Set(plan.hiddenServiceIds ?? []), [plan.hiddenServiceIds]);

  // Per-service run time for each item: the gap from this item's actual start to
  // the next STARTED item's start (in the service's item order). The last started
  // item has no successor → null. Derived, read-only.
  const runSecsByService = useMemo(() => {
    const out: Record<string, Record<string, number | null>> = {};
    for (const svc of services) {
      const starts = plan.runs[svc.id]?.actualStarts ?? {};
      // Item ids that have a start, in this service's order, with their ms.
      const ordered = svc.itemIds
        .map(id => ({ id, ms: starts[id] ? Date.parse(starts[id]!) : NaN }))
        .filter(e => !Number.isNaN(e.ms));
      const map: Record<string, number | null> = {};
      ordered.forEach((e, i) => {
        const nextMs = ordered[i + 1]?.ms;
        map[e.id] = nextMs !== undefined ? Math.max(0, Math.round((nextMs - e.ms) / 1000)) : null;
      });
      out[svc.id] = map;
    }
    return out;
  }, [services, plan.runs]);

  // Day anchor for new edits, per service: scheduled start → plan date → now.
  const baseMsFor = useCallback((svc: ArchivedService, itemId: string): number => {
    const existing = plan.runs[svc.id]?.actualStarts?.[itemId];
    if (existing) { const ms = Date.parse(existing); if (!Number.isNaN(ms)) return ms; }
    if (svc.scheduledStartIso) { const ms = Date.parse(svc.scheduledStartIso); if (!Number.isNaN(ms)) return ms; }
    if (plan.date) { const ms = Date.parse(plan.date); if (!Number.isNaN(ms)) return ms; }
    return Date.now();
  }, [plan]);

  if (services.length === 0) {
    // A plan with run data but no captured structure — i.e. it was recorded
    // before the per-plan archive existed (the original migrated entry). We can't
    // draw the item grid without the snapshot, so show an honest summary.
    const runCount = Object.keys(plan.runs).length;
    return (
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 px-4 py-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-zinc-300 font-semibold">{plan.title === 'Service' ? 'Earlier service' : plan.title}</span>
          {isCurrent && <span className="text-[10px] font-bold uppercase tracking-widest text-cyan-300 border border-cyan-800 bg-cyan-950/50 rounded px-1.5 py-0.5">Current</span>}
          <span className="text-zinc-600 text-xs">plan {plan.planId}</span>
        </div>
        <p className="text-zinc-600 text-xs mt-1">
          Recorded before the plans archive existed — {runCount} run{runCount === 1 ? '' : 's'} saved, but the
          order-of-service snapshot wasn&apos;t captured, so there&apos;s no grid to show.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 overflow-x-auto">
      {/* A real <table>: service columns are inherently side-by-side (no CSS-grid
          fragility). Each service spans two columns — Start | Run. */}
      <table className="w-full border-collapse" style={{ minWidth: 320 + services.length * 152 }}>
        <thead>
          {/* Row 1: title/date + one colSpan-2 cell per service */}
          <tr className="border-b border-zinc-800 bg-zinc-950/60">
            <th className="px-4 py-3 text-left align-top" rowSpan={2}>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-white font-semibold">{plan.title}</span>
                {isCurrent && <span className="text-[10px] font-bold uppercase tracking-widest text-cyan-300 border border-cyan-800 bg-cyan-950/50 rounded px-1.5 py-0.5">Current</span>}
              </div>
              <div className="text-zinc-500 text-xs mt-0.5 font-normal">
                {plan.date ? new Date(plan.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : `plan ${plan.planId}`}
              </div>
            </th>
            {services.map(svc => {
              const hidden = hiddenSet.has(svc.id);
              return (
                <th key={svc.id} colSpan={2} className={`px-2 py-2 border-l border-zinc-800 text-center ${hidden ? 'opacity-50' : ''}`}>
                  <div className="text-white font-semibold text-sm">{svc.label}</div>
                  <div className="flex items-center justify-center gap-1 mt-1">
                    <button
                      onClick={() => onToggleHidden(svc.id, !hidden)}
                      disabled={busy}
                      title={hidden ? 'Hidden from displays — click to show' : 'Shown on displays — click to hide'}
                      className={`text-[10px] font-medium px-1.5 py-0.5 rounded border transition-colors disabled:opacity-40 ${
                        hidden ? 'border-zinc-700 text-zinc-400 hover:bg-zinc-800' : 'border-cyan-800 text-cyan-300 hover:bg-cyan-950'
                      }`}
                    >
                      {hidden ? 'Hidden' : 'Shown'}
                    </button>
                    <button
                      onClick={() => onReset(svc)}
                      disabled={busy}
                      title="Clear this service's recorded times"
                      className="text-[10px] font-medium px-1.5 py-0.5 rounded border border-zinc-700 text-zinc-500 hover:text-red-400 hover:border-red-900 transition-colors disabled:opacity-40"
                    >
                      Reset
                    </button>
                  </div>
                </th>
              );
            })}
          </tr>
          {/* Row 2: Start | Run sub-headers under each service */}
          <tr className="border-b border-zinc-800 bg-zinc-950/40">
            {services.map(svc => (
              <FragmentCols key={svc.id} />
            ))}
          </tr>
        </thead>
        <tbody>
          {plan.items.map((item, idx) => {
            if (item.itemType === 'header') {
              return (
                <tr key={item.id} className="border-b border-zinc-800/60 bg-zinc-950/40">
                  <td colSpan={1 + services.length * 2} className="px-4 py-1.5">
                    <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-[0.2em] mr-2">Section</span>
                    <span className="text-zinc-400 text-xs">{item.title || 'untitled'}</span>
                  </td>
                </tr>
              );
            }
            return (
              <tr key={item.id} className="border-b border-zinc-800/40 hover:bg-zinc-800/20">
                <td className="px-4 py-1.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-5 text-zinc-600 font-mono text-xs shrink-0">{idx + 1}</span>
                    <span className="text-zinc-200 text-sm truncate">{item.title || 'untitled'}</span>
                  </div>
                </td>
                {services.map(svc => {
                  const inService = svc.itemIds.includes(item.id);
                  if (!inService) {
                    return <td key={svc.id} colSpan={2} className="px-2 py-1.5 border-l border-zinc-800/40 text-center text-zinc-700 text-xs">—</td>;
                  }
                  const iso = plan.runs[svc.id]?.actualStarts?.[item.id];
                  const ms = iso ? Date.parse(iso) : null;
                  const runSecs = runSecsByService[svc.id]?.[item.id] ?? null;
                  const overSecs = runSecs !== null && item.allottedSecs > 0 && runSecs > item.allottedSecs;
                  return (
                    <Fragment key={svc.id}>
                      <td className="px-1 py-1.5 border-l border-zinc-800/40 text-center">
                        <input
                          type="time"
                          step={1}
                          defaultValue={ms !== null && !Number.isNaN(ms) ? toTimeInputValue(ms) : ''}
                          onChange={e => {
                            const v = e.target.value;
                            if (!v) { onEditTime(svc.id, item.id, null, 0); return; }
                            const base = baseMsFor(svc, item.id);
                            const newIso = timeValueToIso(base, v);
                            if (newIso) onEditTime(svc.id, item.id, newIso, base);
                          }}
                          className="bg-transparent hover:bg-zinc-800 focus:bg-zinc-800 border border-transparent focus:border-zinc-600 rounded px-0.5 py-0.5 text-xs font-mono text-white tabular-nums w-[84px] text-center transition-colors"
                          title={ms !== null ? `Recorded ${formatClock(ms, true)} — edit to change` : 'Not recorded — set a time'}
                        />
                      </td>
                      <td
                        className={`px-1 py-1.5 text-center text-xs font-mono tabular-nums ${overSecs ? 'text-red-400/80' : 'text-zinc-400'}`}
                        title={runSecs !== null ? `Ran ${formatDuration(runSecs)}${item.allottedSecs > 0 ? ` of ${formatDuration(item.allottedSecs)} allotted` : ''}` : 'No following item — run time unknown'}
                      >
                        {runSecs !== null ? formatDuration(runSecs) : '·'}
                      </td>
                    </Fragment>
                  );
                })}
              </tr>
            );
          })}
          {plan.items.length === 0 && (
            <tr><td colSpan={1 + services.length * 2} className="px-4 py-3 text-zinc-600 text-sm italic">No items recorded for this plan.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Two sub-header cells (Start | Run) for one service's column pair. */
function FragmentCols() {
  return (
    <>
      <th className="px-1 py-1 border-l border-zinc-800 text-[9px] font-bold uppercase tracking-wider text-zinc-600 text-center w-[92px]">Start</th>
      <th className="px-1 py-1 text-[9px] font-bold uppercase tracking-wider text-zinc-600 text-center w-[68px]">Run</th>
    </>
  );
}

// ─── Main ────────────────────────────────────────────────────────────────────────

export function PlansClient({
  initialRuntime, currentPlanId,
}: {
  initialRuntime: LiveRuntime;
  /** Authoritative current plan id from data-pool.json (page-resolved). */
  currentPlanId: string;
}) {
  const [runtime, setRuntime] = useState<LiveRuntime>(initialRuntime);
  const [busy, startTransition] = useTransition();
  const [showPrevious, setShowPrevious] = useState(false);

  const { current, previous } = useMemo(() => {
    const list = Object.values(runtime.plans).sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    // Prefer the page-resolved current id; fall back to the runtime file, then to
    // the most-recently-updated plan.
    const cur =
      list.find(p => p.planId === currentPlanId) ??
      list.find(p => p.planId === runtime.currentPlanId) ??
      list[0];
    const prev = list.filter(p => p.planId !== cur?.planId);
    return { current: cur, previous: prev };
  }, [runtime, currentPlanId]);

  const onToggleHidden = useCallback((planId: string, svcId: string, hidden: boolean) => {
    startTransition(async () => {
      const r = await setServiceHiddenAction(planId, svcId, hidden);
      if (r.success && r.runtime) setRuntime(r.runtime);
    });
  }, []);

  const onReset = useCallback((planId: string, svc: ArchivedService) => {
    if (!window.confirm(`Reset recorded times for ${svc.label}? This clears its run.`)) return;
    startTransition(async () => {
      const r = await resetServiceRunAction(planId, svc.id);
      if (r.success && r.runtime) setRuntime(r.runtime);
    });
  }, []);

  const onEditTime = useCallback((planId: string, svcId: string, itemId: string, iso: string | null) => {
    startTransition(async () => {
      const r = await setItemTimeAction(planId, svcId, itemId, iso);
      if (r.success && r.runtime) setRuntime(r.runtime);
    });
  }, []);

  const renderCard = (plan: ArchivedPlan, isCurrent: boolean) => (
    <PlanCard
      key={plan.planId}
      plan={plan}
      isCurrent={isCurrent}
      busy={busy}
      onToggleHidden={(svcId, hidden) => onToggleHidden(plan.planId, svcId, hidden)}
      onReset={svc => onReset(plan.planId, svc)}
      onEditTime={(svcId, itemId, iso) => onEditTime(plan.planId, svcId, itemId, iso)}
    />
  );

  return (
    <div className="min-h-screen bg-zinc-950 text-white">
      <header className="sticky top-0 z-20 bg-zinc-950/90 backdrop-blur border-b border-zinc-800 px-6 py-4 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-white font-bold text-lg tracking-tight">LIVE · Plans</h1>
          <p className="text-zinc-500 text-xs mt-0.5">One card per service day — times per service, editable. Show/hide on displays.</p>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/live" className="text-xs font-medium text-zinc-300 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors">Operator ↗</Link>
          <Link href="/" className="text-xs font-medium text-zinc-400 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors">← Home</Link>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8 flex flex-col gap-8">
        {!current && (
          <p className="text-zinc-500 text-sm">No recorded plans yet. Run a service from <Link href="/live" className="text-cyan-400">/live</Link> and it&apos;ll appear here.</p>
        )}

        {current && (
          <section className="flex flex-col gap-3">
            <h2 className="text-zinc-400 text-xs font-bold uppercase tracking-widest">Current Plan</h2>
            {renderCard(current, true)}
          </section>
        )}

        {previous.length > 0 && (
          <section className="flex flex-col gap-3">
            <button
              onClick={() => setShowPrevious(v => !v)}
              className="self-start text-zinc-400 text-xs font-bold uppercase tracking-widest hover:text-white transition-colors flex items-center gap-2"
            >
              <span>{showPrevious ? '▾' : '▸'}</span>
              Previous Plans ({previous.length})
            </button>
            {showPrevious && (
              <div className="flex flex-col gap-6">
                {previous.map(p => renderCard(p, false))}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
