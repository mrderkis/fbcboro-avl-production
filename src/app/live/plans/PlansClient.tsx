'use client';

import { useState, useMemo, useCallback, useTransition } from 'react';
import Link from 'next/link';
import {
  setServiceHiddenAction,
  resetServiceRunAction,
} from '@/app/actions/live';
import type { LiveRuntime, ArchivedPlan, ArchivedService } from '@/lib/live/runtimeStore';
import { computeService } from '@/lib/live/engine';
import { formatClock, formatDuration, formatSignedSecs } from '@/lib/live/format';
import type { PlanItem } from '@/lib/live/types';

// ─── Per-service summary, derived from the archived snapshot + run state ─────────

function ServiceCard({
  plan, svc, hidden, onToggleHidden, onReset, busy,
}: {
  plan: ArchivedPlan;
  svc: ArchivedService;
  hidden: boolean;
  onToggleHidden: () => void;
  onReset: () => void;
  busy: boolean;
}) {
  const run = plan.runs[svc.id];
  const byId = useMemo(() => new Map(plan.items.map(i => [i.id, i])), [plan.items]);
  const items = useMemo<PlanItem[]>(
    () => svc.itemIds.map(id => byId.get(id)).filter((i): i is typeof plan.items[number] => !!i)
      .map(i => ({ id: i.id, title: i.title, allottedSecs: i.allottedSecs, header: i.header, itemType: i.itemType })),
    [svc.itemIds, byId],
  );

  const endedMs = run?.endedAtIso ? Date.parse(run.endedAtIso) : null;
  // Use the locked end (or last start) as "now" so a finished service shows final
  // numbers rather than ticking against today's clock.
  const refNow = endedMs
    ?? Math.max(0, ...Object.values(run?.actualStarts ?? {}).map(s => Date.parse(s)).filter(n => !Number.isNaN(n)));
  const scheduledStartMs = svc.scheduledStartIso ? Date.parse(svc.scheduledStartIso) : null;

  const comp = useMemo(() => computeService(items, run?.actualStarts ?? {}, {
    nowMs: refNow || Date.now(),
    scheduledStartMs,
    skippedIds: run?.skippedIds ?? [],
    endedAtMs: endedMs,
  }), [items, run, refNow, scheduledStartMs, endedMs]);

  const startedCount = comp.startedCount;
  const status = run?.endedAtIso ? 'Ended' : startedCount > 0 ? 'In progress' : 'Not run';
  const statusCls = run?.endedAtIso ? 'text-emerald-400' : startedCount > 0 ? 'text-cyan-400' : 'text-zinc-500';

  return (
    <div className={`rounded-xl border ${hidden ? 'border-zinc-800 opacity-50' : 'border-zinc-700'} bg-zinc-900/60`}>
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-zinc-800">
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-white font-semibold">{svc.label}</span>
          <span className={`text-xs font-medium ${statusCls}`}>{status}</span>
          {run?.endedAtIso && <span className="text-zinc-500 text-xs font-mono">ended {formatClock(endedMs)}</span>}
          {comp.serviceDriftSecs !== 0 && startedCount > 0 && (
            <span className={`text-xs font-mono ${comp.serviceDriftSecs > 0 ? 'text-red-400' : 'text-emerald-400'}`}>
              drift {formatSignedSecs(comp.serviceDriftSecs)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button onClick={onToggleHidden} disabled={busy}
            className={`text-xs font-medium px-2.5 py-1 rounded-md border transition-colors disabled:opacity-40 ${
              hidden ? 'border-zinc-700 text-zinc-400 hover:bg-zinc-800' : 'border-cyan-800 text-cyan-300 hover:bg-cyan-950'
            }`}>
            {hidden ? 'Hidden' : 'Shown'}
          </button>
          <button onClick={onReset} disabled={busy}
            className="text-xs font-medium px-2.5 py-1 rounded-md border border-zinc-700 text-zinc-400 hover:text-red-400 hover:border-red-900 transition-colors disabled:opacity-40">
            Reset
          </button>
        </div>
      </div>

      {/* Item-by-item timing */}
      <ul className="divide-y divide-zinc-800/60">
        {comp.rows.map(row => {
          if (!row.cueable) {
            return (
              <li key={row.item.id} className="px-4 py-1.5 bg-zinc-950/40">
                <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-[0.2em] mr-2">Section</span>
                <span className="text-zinc-400 text-xs">{row.item.title || 'untitled'}</span>
              </li>
            );
          }
          const skipped = row.status === 'skipped';
          return (
            <li key={row.item.id} className="px-4 py-1.5 flex items-center gap-3 text-sm">
              <span className="w-5 text-zinc-600 font-mono text-xs shrink-0">{row.index + 1}</span>
              <span className={`flex-1 truncate ${skipped ? 'text-zinc-600 line-through' : 'text-zinc-200'}`}>
                {row.item.title || 'untitled'}
                {row.item.leader && <span className="text-cyan-300/70 text-xs"> · ♪ {row.item.leader}</span>}
              </span>
              <span className="text-zinc-500 font-mono text-xs shrink-0 w-16 text-right">
                {row.actualStartMs !== null ? formatClock(row.actualStartMs) : skipped ? 'skipped' : '—'}
              </span>
              <span className="text-zinc-600 font-mono text-xs shrink-0 w-20 text-right">
                {row.actualDurationSecs !== null && !skipped
                  ? <span className={row.actualDurationSecs > row.item.allottedSecs ? 'text-red-400/80' : 'text-emerald-400/70'}>
                      {formatDuration(row.actualDurationSecs)} / {formatDuration(row.item.allottedSecs)}
                    </span>
                  : <>{formatDuration(row.item.allottedSecs)}</>}
              </span>
            </li>
          );
        })}
        {comp.rows.length === 0 && (
          <li className="px-4 py-3 text-zinc-600 text-sm italic">No items recorded for this service.</li>
        )}
      </ul>
    </div>
  );
}

// ─── Main ────────────────────────────────────────────────────────────────────────

export function PlansClient({ initialRuntime }: { initialRuntime: LiveRuntime }) {
  const [runtime, setRuntime] = useState<LiveRuntime>(initialRuntime);
  const [busy, startTransition] = useTransition();

  const plans = useMemo(() => {
    const list = Object.values(runtime.plans);
    // Current plan first, then by most-recently-updated.
    return list.sort((a, b) => {
      if (a.planId === runtime.currentPlanId) return -1;
      if (b.planId === runtime.currentPlanId) return 1;
      return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
    });
  }, [runtime]);

  const onToggleHidden = useCallback((planId: string, svc: ArchivedService, currentlyHidden: boolean) => {
    startTransition(async () => {
      const r = await setServiceHiddenAction(planId, svc.id, !currentlyHidden);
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

  return (
    <div className="min-h-screen bg-zinc-950 text-white">
      <header className="sticky top-0 z-20 bg-zinc-950/90 backdrop-blur border-b border-zinc-800 px-6 py-4 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-white font-bold text-lg tracking-tight">LIVE · Plans</h1>
          <p className="text-zinc-500 text-xs mt-0.5">Recorded services — review timings, reset runs, show/hide on displays</p>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/live" className="text-xs font-medium text-zinc-300 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors">Operator ↗</Link>
          <Link href="/" className="text-xs font-medium text-zinc-400 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors">← Home</Link>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-6 py-8 flex flex-col gap-8">
        {plans.length === 0 && (
          <p className="text-zinc-500 text-sm">No recorded plans yet. Run a service from <Link href="/live" className="text-cyan-400">/live</Link> and it&apos;ll appear here.</p>
        )}
        {plans.map(plan => {
          const hiddenSet = new Set(plan.hiddenServiceIds ?? []);
          const isCurrent = plan.planId === runtime.currentPlanId;
          return (
            <section key={plan.planId} className="flex flex-col gap-3">
              <div className="flex items-baseline gap-3 flex-wrap">
                <h2 className="text-white font-semibold">{plan.title}</h2>
                {isCurrent && <span className="text-[10px] font-bold uppercase tracking-widest text-cyan-300 border border-cyan-800 bg-cyan-950/50 rounded px-2 py-0.5">Current</span>}
                {plan.date && <span className="text-zinc-500 text-xs font-mono">{new Date(plan.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}</span>}
                <span className="text-zinc-600 text-xs">plan {plan.planId}</span>
              </div>
              <div className="flex flex-col gap-3">
                {plan.services.length === 0 && (
                  <p className="text-zinc-600 text-sm italic">No service snapshot yet — open /live to record one.</p>
                )}
                {plan.services.map(svc => (
                  <ServiceCard
                    key={svc.id}
                    plan={plan}
                    svc={svc}
                    hidden={hiddenSet.has(svc.id)}
                    busy={busy}
                    onToggleHidden={() => onToggleHidden(plan.planId, svc, hiddenSet.has(svc.id))}
                    onReset={() => onReset(plan.planId, svc)}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </main>
    </div>
  );
}
