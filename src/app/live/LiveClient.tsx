'use client';

import { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { saveRunAction, loadLivePlanAction } from '@/app/actions/live';
import {
  computeService,
  nextCue,
  backCue,
  jumpCut,
  nudgeActualStart,
  clearActualStart,
  setActualStart,
  resetRun,
} from '@/lib/live/engine';
import { formatClock, formatDuration, formatSignedSecs } from '@/lib/live/format';
import type {
  ActualStarts,
  ComputedRow,
  LivePlan,
  PlanItem,
  ServiceComputation,
  ServiceRun,
} from '@/lib/live/types';

export type LiveMode = 'operate' | 'show';

// ─── Live clock (useSyncExternalStore — no setState-in-effect, SSR-safe) ────────
// A single shared 500 ms ticker. getServerSnapshot returns 0 so SSR and the first
// client render agree; `now === 0` therefore doubles as the "not mounted" guard.

let nowCache = 0;
function subscribeNow(onChange: () => void): () => void {
  nowCache = Date.now();
  const id = setInterval(() => { nowCache = Date.now(); onChange(); }, 500);
  return () => clearInterval(id);
}
function useNow(): number {
  return useSyncExternalStore(subscribeNow, () => nowCache, () => 0);
}

// ─── Time-input helpers (local clock ⇄ epoch ms) ────────────────────────────────

function toTimeInputValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fromTimeInputValue(baseMs: number, value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return null;
  const d = new Date(baseMs);
  d.setHours(Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 0, 0);
  return d.getTime();
}

function VarianceChip({ secs }: { secs: number | null }) {
  if (secs === null) return null;
  const cls =
    secs > 0
      ? 'bg-red-950 border-red-800 text-red-300'
      : secs < 0
        ? 'bg-emerald-950 border-emerald-800 text-emerald-300'
        : 'bg-zinc-800 border-zinc-700 text-zinc-400';
  return (
    <span className={`text-xs font-mono font-semibold px-2 py-0.5 rounded-md border ${cls}`}>
      {formatSignedSecs(secs)}
    </span>
  );
}

// ─── Shared props passed to each view ───────────────────────────────────────────

interface ViewProps {
  plan: LivePlan;
  runIds: string[];
  activeRunId: string;
  onSelectRun: (id: string) => void;
  run: ServiceRun;
  comp: ServiceComputation;
  nowMs: number;
  mounted: boolean;
  onNext: () => void;
  onBack: () => void;
  onJump: (id: string) => void;
  onNudge: (id: string, deltaSecs: number) => void;
  onClear: (id: string) => void;
  onEditTime: (row: ComputedRow, value: string) => void;
  onResetRun: () => void;
  editingId: string | null;
  setEditingId: (id: string | null) => void;
}

// ─── Main controller ─────────────────────────────────────────────────────────────

export function LiveClient({ initialPlan, mode }: { initialPlan: LivePlan; mode: LiveMode }) {
  const [plan, setPlan] = useState<LivePlan>(initialPlan);
  const runIds = useMemo(() => Object.keys(plan.runs), [plan.runs]);
  const [activeRunId, setActiveRunId] = useState<string>(runIds[0] ?? '');
  const nowMs = useNow();
  const mounted = nowMs > 0;
  const [editingId, setEditingId] = useState<string | null>(null);
  const savingRef = useRef(false);

  // Live cross-browser sync — apply broadcasts unless we're mid-save (our echo).
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('live:update', (incoming: LivePlan) => {
        if (savingRef.current) return;
        setPlan(incoming);
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  // Slow refresh of the PCO-derived plan (server-cached 5 min, so this is cheap
  // and good-citizen). Keeps item lengths / service membership / other operators'
  // cues current without any new PCO polling primitives.
  useEffect(() => {
    const id = setInterval(() => {
      if (savingRef.current) return;
      void loadLivePlanAction().then(p => { if (!savingRef.current) setPlan(p); }).catch(() => {});
    }, 60_000);
    return () => clearInterval(id);
  }, []);

  const run = activeRunId ? plan.runs[activeRunId] : undefined;

  // The items that belong to THIS service, in order (per-run subset of planData).
  const byId = useMemo(() => new Map(plan.planData.map(p => [p.id, p])), [plan.planData]);
  const runItems = useMemo<PlanItem[]>(
    () => (run ? run.itemIds.map(id => byId.get(id)).filter((p): p is PlanItem => !!p) : []),
    [run, byId],
  );

  const scheduledStartMs = useMemo(() => {
    const iso = run?.scheduledStartIso;
    if (!iso) return null;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : ms;
  }, [run?.scheduledStartIso]);

  const comp = useMemo(
    () => (run ? computeService(runItems, run.actualStarts, { nowMs, scheduledStartMs }) : null),
    [run, runItems, nowMs, scheduledStartMs],
  );

  const applyStarts = useCallback(
    (next: ActualStarts) => {
      if (!run) return;
      const runId = run.id;
      setPlan(prev => {
        const target = prev.runs[runId];
        if (!target) return prev;
        return { ...prev, runs: { ...prev.runs, [runId]: { ...target, actualStarts: next } } };
      });
      savingRef.current = true;
      void saveRunAction(runId, next).finally(() => { savingRef.current = false; });
    },
    [run],
  );

  const onNext = useCallback(() => {
    if (run) applyStarts(nextCue(run.actualStarts, runItems, Date.now()));
  }, [run, runItems, applyStarts]);
  const onBack = useCallback(() => {
    if (run) applyStarts(backCue(run.actualStarts, runItems));
  }, [run, runItems, applyStarts]);
  const onJump = useCallback((itemId: string) => {
    if (run) applyStarts(jumpCut(run.actualStarts, itemId, Date.now()));
  }, [run, applyStarts]);
  const onNudge = useCallback((itemId: string, deltaSecs: number) => {
    if (run) applyStarts(nudgeActualStart(run.actualStarts, itemId, deltaSecs));
  }, [run, applyStarts]);
  const onClear = useCallback((itemId: string) => {
    if (run) applyStarts(clearActualStart(run.actualStarts, itemId));
  }, [run, applyStarts]);
  const onEditTime = useCallback((row: ComputedRow, value: string) => {
    if (!run) return;
    const base = row.actualStartMs ?? Date.now();
    const ms = fromTimeInputValue(base, value);
    if (ms === null) return;
    applyStarts(setActualStart(run.actualStarts, row.item.id, new Date(ms).toISOString()));
  }, [run, applyStarts]);
  const onResetRun = useCallback(() => {
    if (run && window.confirm(`Reset all cue times for ${run.label}? This cannot be undone.`)) {
      applyStarts(resetRun());
    }
  }, [run, applyStarts]);

  const onSelectRun = useCallback((id: string) => { setActiveRunId(id); setEditingId(null); }, []);

  if (!run || !comp) {
    return (
      <div className="min-h-screen bg-zinc-950 text-white flex items-center justify-center p-6">
        <div className="text-center max-w-md">
          <h1 className="text-xl font-semibold">No service plan available</h1>
          <p className="text-zinc-400 text-sm mt-2">
            Run a PCO sync (Admin) to load the order of service, or add a sample at{' '}
            <code className="text-cyan-400">src/data/live-plan.json</code>.
          </p>
          <Link href="/" className="inline-block mt-6 text-sm text-zinc-400 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg">
            ← Home
          </Link>
        </div>
      </div>
    );
  }

  const viewProps: ViewProps = {
    plan, runIds, activeRunId, onSelectRun, run, comp, nowMs, mounted,
    onNext, onBack, onJump, onNudge, onClear, onEditTime, onResetRun, editingId, setEditingId,
  };

  return mode === 'show' ? <ShowView {...viewProps} /> : <OperatorView {...viewProps} />;
}

// ─── Run selector (shared) ──────────────────────────────────────────────────────

function RunTabs({ plan, runIds, activeRunId, onSelectRun, big }: Pick<ViewProps, 'plan' | 'runIds' | 'activeRunId' | 'onSelectRun'> & { big?: boolean }) {
  return (
    <div className="flex items-center gap-1 overflow-x-auto">
      {runIds.map(id => {
        const r = plan.runs[id];
        if (!r) return null;
        const active = id === activeRunId;
        return (
          <button
            key={id}
            onClick={() => onSelectRun(id)}
            className={`${big ? 'px-5 py-2 text-base' : 'px-4 py-3 text-sm'} font-medium border-b-2 whitespace-nowrap transition-colors ${
              active ? 'border-cyan-400 text-white' : 'border-transparent text-zinc-500 hover:text-zinc-300'
            }`}
          >
            {r.label}
          </button>
        );
      })}
    </div>
  );
}

// ─── OPERATOR view ───────────────────────────────────────────────────────────────

function OperatorView(p: ViewProps) {
  const { plan, comp, nowMs, mounted, editingId, setEditingId } = p;
  const current = comp.currentIndex >= 0 ? comp.rows[comp.currentIndex] : null;
  const atEnd = comp.nextCueableIndex < 0;
  const drift = comp.serviceDriftSecs;
  const driftCls = drift > 0 ? 'text-red-400' : drift < 0 ? 'text-emerald-400' : 'text-zinc-400';

  return (
    <div className="min-h-screen bg-zinc-950 text-white">
      <header className="sticky top-0 z-20 bg-zinc-950/90 backdrop-blur border-b border-zinc-800 px-6 py-4 flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-white font-bold text-lg tracking-tight">LIVE · {plan.title}</h1>
          <p className="text-zinc-500 text-xs mt-0.5">Operator console — manual control, drift calculated live</p>
        </div>
        <div className="flex items-center gap-4">
          <div className="text-right">
            <div className="text-zinc-500 text-[10px] uppercase tracking-widest">Clock</div>
            <div className="text-white font-mono text-sm tabular-nums">{mounted ? formatClock(nowMs, true) : '—'}</div>
          </div>
          <div className="text-right">
            <div className="text-zinc-500 text-[10px] uppercase tracking-widest">Drift</div>
            <div className={`font-mono text-sm font-semibold tabular-nums ${driftCls}`}>{formatSignedSecs(drift)}</div>
          </div>
          <Link href="/live/show" className="text-xs font-medium text-zinc-300 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors">Show view ↗</Link>
          <Link href="/" className="text-xs font-medium text-zinc-400 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors">← Home</Link>
        </div>
      </header>

      <div className="sticky top-[73px] z-10 bg-zinc-950/90 backdrop-blur border-b border-zinc-800 px-6">
        <div className="max-w-4xl mx-auto flex items-center gap-1">
          <RunTabs plan={p.plan} runIds={p.runIds} activeRunId={p.activeRunId} onSelectRun={p.onSelectRun} />
          <button onClick={p.onResetRun} className="ml-auto text-xs font-medium text-zinc-500 hover:text-red-400 px-3 py-1.5 transition-colors" title="Clear all cue times for this run">Reset run</button>
        </div>
      </div>

      <main className="max-w-4xl mx-auto px-6 py-6 flex flex-col gap-6">
        {/* Current cue panel */}
        <section className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6">
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="min-w-0">
              <div className="text-zinc-500 text-[10px] uppercase tracking-widest mb-1">{current ? 'On Air' : 'Not started'}</div>
              <div className="text-white font-bold text-2xl leading-tight truncate">{current ? current.item.title : 'Service has not begun'}</div>
              {current && (
                <div className="text-zinc-400 text-sm mt-1 font-mono">
                  Started {formatClock(current.actualStartMs, true)} · allotted {formatDuration(current.item.allottedSecs)}
                </div>
              )}
            </div>
            {current && (
              <div className="text-right">
                <div className="text-zinc-500 text-[10px] uppercase tracking-widest">Elapsed</div>
                <div className="text-white font-mono text-3xl font-bold tabular-nums">{mounted ? formatDuration(current.elapsedSecs ?? 0) : '—'}</div>
              </div>
            )}
          </div>

          {current && (
            <div className="mt-4 h-2 rounded-full bg-zinc-800 overflow-hidden">
              <div
                className={`h-full rounded-full transition-[width] duration-500 ${(current.elapsedSecs ?? 0) > current.item.allottedSecs ? 'bg-red-500' : 'bg-cyan-500'}`}
                style={{ width: `${Math.min(100, ((current.elapsedSecs ?? 0) / Math.max(1, current.item.allottedSecs)) * 100)}%` }}
              />
            </div>
          )}

          <div className="mt-5 flex items-center gap-3">
            <button onClick={p.onBack} disabled={comp.currentIndex < 0} className="flex-1 py-4 rounded-xl bg-zinc-800 text-white font-semibold text-lg hover:bg-zinc-700 active:bg-zinc-600 disabled:opacity-30 disabled:cursor-not-allowed transition-colors">← Back</button>
            <button onClick={p.onNext} disabled={atEnd} className="flex-[2] py-4 rounded-xl bg-cyan-600 text-white font-bold text-lg hover:bg-cyan-500 active:bg-cyan-700 disabled:opacity-30 disabled:cursor-not-allowed transition-colors">{comp.currentIndex < 0 ? 'Start Service →' : 'Next →'}</button>
          </div>
        </section>

        {/* Rundown */}
        <section className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
          <div className="px-6 py-3 border-b border-zinc-800 flex items-center justify-between">
            <h2 className="text-white font-semibold text-sm tracking-widest uppercase">Rundown</h2>
            <span className="text-zinc-500 text-xs font-mono">
              total {formatDuration(comp.totalAllottedSecs)}
              {comp.projectedEndMs !== null && <> · ends ~{formatClock(comp.projectedEndMs)}</>}
            </span>
          </div>
          <ul>
            {comp.rows.map(row => {
              // Section headers (e.g. "Congregational Prayer Time", "Choir Song")
              // render as a non-interactive divider — shown, but never cued.
              if (!row.cueable) {
                return (
                  <li key={row.item.id} className="border-b border-zinc-800/70 last:border-0 bg-zinc-950/60">
                    <div className="px-4 py-2 flex items-center gap-2">
                      <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-[0.2em]">Section</span>
                      <span className="text-zinc-300 text-sm font-semibold truncate">
                        {row.item.title || <span className="italic text-zinc-600">untitled</span>}
                      </span>
                    </div>
                  </li>
                );
              }
              const isCurrent = row.status === 'current';
              const isEditing = editingId === row.item.id;
              const rowBg = isCurrent ? 'bg-cyan-950/40' : row.status === 'skipped' ? 'bg-zinc-900' : 'bg-transparent';
              const titleCls = row.status === 'skipped' ? 'text-zinc-500 line-through' : row.status === 'upcoming' ? 'text-zinc-300' : 'text-white';
              return (
                <li key={row.item.id} className={`border-b border-zinc-800/70 last:border-0 ${rowBg} ${isCurrent ? 'ring-1 ring-inset ring-cyan-500/40' : ''}`}>
                  <div className="flex items-center gap-3 px-4 py-3">
                    <button onClick={() => p.onJump(row.item.id)} className="flex items-center gap-3 flex-1 min-w-0 text-left group" title="Click to cue this item now (jump cut)">
                      <span className="w-6 text-center text-zinc-600 font-mono text-xs shrink-0">{row.index + 1}</span>
                      <span className="min-w-0">
                        <span className={`block font-medium truncate ${titleCls}`}>
                          {row.item.title || <span className="italic text-zinc-600">untitled</span>}
                          {isCurrent && <span className="ml-2 text-cyan-400 text-xs font-bold">● LIVE</span>}
                        </span>
                        <span className="block text-zinc-600 text-xs font-mono">
                          {row.item.header ? `${row.item.header} · ` : ''}{formatDuration(row.item.allottedSecs)}
                          <span className="opacity-0 group-hover:opacity-100 transition-opacity"> · jump cut</span>
                        </span>
                      </span>
                    </button>
                    <div className="flex items-center gap-3 shrink-0">
                      <div className="text-right">
                        <div className="text-zinc-600 text-[10px] uppercase tracking-wider">{row.actualStartMs !== null ? 'actual' : row.status === 'upcoming' ? 'projected' : 'expected'}</div>
                        {isEditing && row.actualStartMs !== null ? (
                          <input
                            type="time" step={1} defaultValue={toTimeInputValue(row.actualStartMs)} autoFocus
                            onBlur={e => { p.onEditTime(row, e.target.value); setEditingId(null); }}
                            onKeyDown={e => { if (e.key === 'Enter') { p.onEditTime(row, e.currentTarget.value); setEditingId(null); } if (e.key === 'Escape') setEditingId(null); }}
                            className="bg-zinc-800 border border-zinc-600 rounded px-1.5 py-0.5 text-sm font-mono text-white w-28"
                          />
                        ) : (
                          <button onClick={() => row.actualStartMs !== null && setEditingId(row.item.id)} disabled={row.actualStartMs === null} className="text-white font-mono text-sm tabular-nums disabled:text-zinc-500 hover:text-cyan-400 disabled:hover:text-zinc-500 transition-colors" title={row.actualStartMs !== null ? 'Click to edit start time' : undefined}>
                            {formatClock(row.displayStartMs, true)}
                          </button>
                        )}
                      </div>
                      <div className="w-16 text-right"><VarianceChip secs={row.varianceSecs} /></div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0 w-[132px] justify-end">
                      {row.actualStartMs !== null && (
                        <>
                          <button onClick={() => p.onNudge(row.item.id, -15)} className="text-xs font-mono px-1.5 py-1 rounded border border-zinc-700 text-zinc-300 hover:bg-zinc-800 transition-colors" title="Shift start 15s earlier">−15s</button>
                          <button onClick={() => p.onNudge(row.item.id, 15)} className="text-xs font-mono px-1.5 py-1 rounded border border-zinc-700 text-zinc-300 hover:bg-zinc-800 transition-colors" title="Shift start 15s later">+15s</button>
                          <button onClick={() => p.onClear(row.item.id)} className="text-zinc-600 hover:text-red-400 px-1.5 py-1 transition-colors" title="Clear this cue time">✕</button>
                        </>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <p className="text-zinc-600 text-xs">
          Click any row to <strong>jump-cut</strong>. <strong>Back</strong> clears the current cue. Click an
          <strong> actual</strong> time to edit, or use −15s / +15s to retrofit. Everything recalculates live and
          syncs to all browsers (operator + show).
        </p>
      </main>
    </div>
  );
}

// ─── SHOW view (presenter: previous / current / next + timers) ───────────────────

function bigCountdown(secs: number): string {
  // m:ss, allowing a leading "-" for overage.
  const neg = secs < 0;
  const base = formatDuration(Math.abs(secs));
  return neg ? `-${base}` : base;
}

function ShowView(p: ViewProps) {
  const { comp, nowMs, mounted, run } = p;
  const idx = comp.currentIndex;
  const current = idx >= 0 ? comp.rows[idx] : null;
  // Previous / next CUEABLE program items — section headers are skipped here so
  // "Up Next" never lands on a header. nextCueableIndex is precomputed; scan back
  // for the previous one.
  const next = comp.nextCueableIndex >= 0 ? comp.rows[comp.nextCueableIndex] ?? null : null;
  let prev: typeof current = null;
  for (let i = idx - 1; i >= 0; i--) {
    const r = comp.rows[i];
    if (r?.cueable) { prev = r; break; }
  }

  const allotted = current?.item.allottedSecs ?? 0;
  const elapsed = current?.elapsedSecs ?? 0;
  const remaining = allotted - elapsed;
  const over = remaining < 0;
  const pct = allotted > 0 ? Math.min(100, (elapsed / allotted) * 100) : 0;

  const drift = comp.serviceDriftSecs;
  const driftCls = drift > 0 ? 'text-red-400' : drift < 0 ? 'text-emerald-400' : 'text-zinc-500';

  return (
    <div className="min-h-screen bg-black text-white flex flex-col">
      {/* Top status bar */}
      <header className="flex items-center justify-between px-8 py-4 border-b border-white/10">
        <div className="flex items-center gap-4">
          <RunTabs plan={p.plan} runIds={p.runIds} activeRunId={p.activeRunId} onSelectRun={p.onSelectRun} big />
        </div>
        <div className="flex items-center gap-8">
          <div className="text-right">
            <div className="text-zinc-500 text-xs uppercase tracking-widest">Clock</div>
            <div className="font-mono text-2xl font-bold tabular-nums">{mounted ? formatClock(nowMs) : '—'}</div>
          </div>
          <div className="text-right">
            <div className="text-zinc-500 text-xs uppercase tracking-widest">Drift</div>
            <div className={`font-mono text-2xl font-bold tabular-nums ${driftCls}`}>{formatSignedSecs(drift)}</div>
          </div>
          <Link href="/live" className="text-xs font-medium text-zinc-500 hover:text-white border border-white/15 px-3 py-1.5 rounded-lg transition-colors">Operator ↗</Link>
        </div>
      </header>

      {/* Center stack */}
      <main className="flex-1 flex flex-col items-center justify-center px-8 gap-6 py-6">
        {/* Previous */}
        <div className="w-full max-w-5xl text-center">
          <div className="text-zinc-600 text-sm uppercase tracking-[0.3em] mb-1">Previous</div>
          <div className="text-zinc-500 text-2xl font-semibold truncate">{prev ? prev.item.title : '—'}</div>
        </div>

        {/* Current — dominant */}
        <div className="w-full max-w-5xl text-center rounded-3xl border border-white/10 bg-white/[0.03] px-8 py-10">
          <div className="text-cyan-400 text-sm uppercase tracking-[0.3em] mb-3 font-bold">
            {current ? '● On Now' : 'Standing By'}
          </div>
          <div className="text-white font-black leading-none tracking-tight" style={{ fontSize: 'clamp(2.5rem, 8vw, 7rem)' }}>
            {current ? (current.item.title || 'Untitled') : run.label}
          </div>

          {current && (
            <>
              <div className={`mt-8 font-mono font-black tabular-nums leading-none ${over ? 'text-red-500' : 'text-white'}`} style={{ fontSize: 'clamp(3rem, 12vw, 10rem)' }}>
                {mounted ? bigCountdown(remaining) : '—'}
              </div>
              <div className="mt-3 text-zinc-400 text-xl font-mono">
                {over ? 'over by ' : 'remaining · '}
                {mounted ? formatDuration(elapsed) : '0:00'} of {formatDuration(allotted)}
              </div>
              <div className="mt-6 h-3 max-w-3xl mx-auto rounded-full bg-white/10 overflow-hidden">
                <div className={`h-full rounded-full transition-[width] duration-500 ${over ? 'bg-red-500' : 'bg-cyan-500'}`} style={{ width: `${pct}%` }} />
              </div>
            </>
          )}
        </div>

        {/* Next */}
        <div className="w-full max-w-5xl text-center">
          <div className="text-zinc-600 text-sm uppercase tracking-[0.3em] mb-1">Next</div>
          <div className="text-zinc-300 text-3xl font-bold truncate">{next ? (next.item.title || 'Untitled') : '— End of service —'}</div>
          {next && <div className="text-zinc-600 text-lg font-mono mt-1">{formatDuration(next.item.allottedSecs)}</div>}
        </div>
      </main>

      {/* Bottom service timeline */}
      <footer className="px-8 py-4 border-t border-white/10 flex items-center justify-between text-center">
        <div>
          <div className="text-zinc-600 text-xs uppercase tracking-widest">Service total</div>
          <div className="font-mono text-xl font-bold tabular-nums">{formatDuration(comp.totalAllottedSecs)}</div>
        </div>
        <div>
          <div className="text-zinc-600 text-xs uppercase tracking-widest">Items done</div>
          <div className="font-mono text-xl font-bold tabular-nums">{comp.startedCount} / {comp.cueableCount}</div>
        </div>
        <div>
          <div className="text-zinc-600 text-xs uppercase tracking-widest">Projected end</div>
          <div className="font-mono text-xl font-bold tabular-nums">{comp.projectedEndMs !== null ? formatClock(comp.projectedEndMs) : '—'}</div>
        </div>
      </footer>
    </div>
  );
}
