'use client';

import { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore, type ReactNode } from 'react';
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
  toggleSkip,
  isLastCue,
  pickShowRun,
} from '@/lib/live/engine';
import {
  formatClock,
  formatDuration,
  formatSignedSecs,
  formatLongCountdown,
  formatDayDate,
} from '@/lib/live/format';
import type {
  ComputedRow,
  LivePlan,
  PlanItem,
  RunState,
  RunTiming,
  ServiceComputation,
  ServiceRun,
  ShowPhase,
} from '@/lib/live/types';
import { DEFAULT_UI_CONFIG, type LiveShowUiConfig, type UiConfig } from '@/config/uiDefaults';

export type LiveMode = 'operate' | 'show';

// ─── Live clock (useSyncExternalStore — no setState-in-effect, SSR-safe) ────────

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

// ─── FitText — scales text to fill its container's width ─────────────────────────
// The show screen runs on TVs of varying width; long strings ("6d 23h 14m",
// long item titles) used to overflow. FitText measures the available width and
// sizes the font so one line fits, capped at maxPx, then nudged by `scale`
// (the editable Live Show config multiplier). Single-line, no wrapping.

function FitText({
  children, fill = 0.94, maxPx = 320, minPx = 12, scale = 1, weight = 900,
  className, color, mono = false,
}: {
  children: React.ReactNode;
  /** Fraction of container width to fill (0–1). */
  fill?: number;
  maxPx?: number;
  minPx?: number;
  /** Config multiplier applied on top of the fit. */
  scale?: number;
  weight?: number;
  className?: string;
  color?: string;
  mono?: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [fontPx, setFontPx] = useState(48);

  useEffect(() => {
    const wrap = wrapRef.current;
    const el = textRef.current;
    if (!wrap || !el) return;
    let raf = 0;
    const fit = () => {
      const avail = wrap.clientWidth * fill;
      const w = el.scrollWidth;
      if (avail <= 0 || w <= 0) return;
      const cur = parseFloat(getComputedStyle(el).fontSize) || 48;
      // Width is linear in font size for a single nowrap line → one step is exact.
      const next = Math.max(minPx, Math.min(maxPx, cur * (avail / w) * scale));
      if (Math.abs(next - cur) > 0.5) setFontPx(next);
    };
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(fit); });
    ro.observe(wrap);
    raf = requestAnimationFrame(fit);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [children, fill, maxPx, minPx, scale]);

  return (
    <div ref={wrapRef} className={`w-full ${className ?? ''}`} style={{ overflow: 'hidden' }}>
      <span
        ref={textRef}
        style={{
          display: 'inline-block',
          whiteSpace: 'nowrap',
          fontSize: fontPx,
          lineHeight: 1.05,
          fontWeight: weight,
          color,
          fontFamily: mono ? 'ui-monospace, monospace' : undefined,
          fontVariantNumeric: mono ? 'tabular-nums' : undefined,
        }}
      >
        {children}
      </span>
    </div>
  );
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
  onToggleSkip: (id: string) => void;
  onSkipNext: () => void;
  editingId: string | null;
  setEditingId: (id: string | null) => void;
  /** Show-view auto-follow phase ('pre' | 'live' | 'next-week'). */
  showPhase: ShowPhase;
  /** Epoch ms the show view counts down to in 'pre'/'next-week' (null in 'live'). */
  countdownToMs: number | null;
  /** Editable show-text sizing (live via config:update). */
  liveShow: LiveShowUiConfig;
  /** Demo mode — local-only state; shows a DEMO badge. */
  demo: boolean;
}

// ─── Main controller ─────────────────────────────────────────────────────────────

export function LiveClient({
  initialPlan, mode, initialLiveShowConfig, demo = false,
}: {
  initialPlan: LivePlan;
  mode: LiveMode;
  initialLiveShowConfig?: LiveShowUiConfig;
  /** Demo mode: drive the layout locally, never persist or broadcast. */
  demo?: boolean;
}) {
  const [plan, setPlan] = useState<LivePlan>(initialPlan);
  const runIds = useMemo(() => Object.keys(plan.runs), [plan.runs]);
  const [activeRunId, setActiveRunId] = useState<string>(runIds[0] ?? '');
  const nowMs = useNow();
  const mounted = nowMs > 0;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [liveShow, setLiveShow] = useState<LiveShowUiConfig>(
    initialLiveShowConfig ?? DEFAULT_UI_CONFIG.liveShow,
  );
  const savingRef = useRef(false);

  // Live cross-browser sync. Three paths keep every open window current:
  //  1. `live:run` deltas — fired the instant ANY operator acts (before any disk
  //     /PCO work server-side), carrying just the changed run's state. Merged in
  //     place for true real-time Next/Skip/End across all windows.
  //  2. `live:update` — a full-plan push (e.g. order-of-service changes). Kept
  //     for completeness; replaces the whole plan.
  //  3. `connect` — fires on initial load AND every reconnect (server reload or
  //     a network blip). Pulls the freshly-assembled plan (persisted
  //     live-runtime.json + PCO cache) so a reloaded server or a window that
  //     missed a delta self-heals to the stored state instead of sitting stale.
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      // Prefer websocket FIRST (polling kept only as fallback). Default socket.io
      // connects on polling then upgrades to websocket — but that upgrade was
      // observed taking ~8s here, leaving pushes on slow polling meanwhile, which
      // made every window lag. Trying websocket up front removes that window.
      const socket = io({ path: '/api/socket', transports: ['websocket', 'polling'] });

      if (!demo) socket.on('connect', () => {
        if (savingRef.current) return;
        void loadLivePlanAction()
          .then(p => { if (!savingRef.current) setPlan(p); })
          .catch(() => {});
      });

      if (!demo) socket.on('live:run', (msg: { serviceId: string; state: RunState }) => {
        if (savingRef.current) return; // ignore our own echo
        setPlan(prev => {
          const t = prev.runs[msg.serviceId];
          if (!t) return prev;
          return {
            ...prev,
            runs: {
              ...prev.runs,
              [msg.serviceId]: {
                ...t,
                actualStarts: msg.state.actualStarts,
                skippedIds: msg.state.skippedIds,
                endedAtIso: msg.state.endedAtIso,
              },
            },
          };
        });
      });

      if (!demo) socket.on('live:update', (incoming: LivePlan) => {
        if (savingRef.current) return;
        setPlan(incoming);
      });

      // Live show-text sizing edits from the /config "Live Show" tab.
      socket.on('config:update', (cfg: UiConfig) => {
        if (cfg?.liveShow) setLiveShow(cfg.liveShow);
      });

      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, [demo]);

  // Slow refresh of the PCO-derived plan (server-cached 5 min, good-citizen).
  useEffect(() => {
    if (demo) return; // demo mode: no PCO refresh, plan is local-only
    const id = setInterval(() => {
      if (savingRef.current) return;
      void loadLivePlanAction().then(p => { if (!savingRef.current) setPlan(p); }).catch(() => {});
    }, 60_000);
    return () => clearInterval(id);
  }, [demo]);

  // Show-view auto-follow: derive which service to display from run timing, so
  // the show screen counts down to the upcoming service, switches to the live
  // rundown when it starts, advances to the next service when one ends, and rolls
  // over to a next-week countdown once all of today's services are done — all
  // hands-free, recomputed whenever run data changes (a start or an end).
  const runTimings = useMemo<RunTiming[]>(
    () => runIds.map(id => {
      const r = plan.runs[id]!;
      const s = r.scheduledStartIso ? Date.parse(r.scheduledStartIso) : NaN;
      const e = r.endedAtIso ? Date.parse(r.endedAtIso) : NaN;
      return {
        id,
        scheduledStartMs: Number.isNaN(s) ? null : s,
        endedAtMs: Number.isNaN(e) ? null : e,
        started: Object.keys(r.actualStarts).length > 0,
      };
    }),
    [plan.runs, runIds],
  );
  const showSelection = useMemo(() => pickShowRun(runTimings), [runTimings]);

  // Operator drives the active run manually (tabs); show follows the selection.
  const effectiveRunId = mode === 'show'
    ? (showSelection?.runId ?? activeRunId)
    : activeRunId;
  const showPhase: ShowPhase = mode === 'show' ? (showSelection?.phase ?? 'pre') : 'live';
  const countdownToMs = mode === 'show' ? (showSelection?.countdownToMs ?? null) : null;

  const run = effectiveRunId ? plan.runs[effectiveRunId] : undefined;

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

  const endedAtMs = useMemo(() => {
    const iso = run?.endedAtIso;
    if (!iso) return null;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : ms;
  }, [run?.endedAtIso]);

  const comp = useMemo(
    () => (run ? computeService(runItems, run.actualStarts, {
      nowMs, scheduledStartMs, skippedIds: run.skippedIds, endedAtMs,
    }) : null),
    [run, runItems, nowMs, scheduledStartMs, endedAtMs],
  );

  // Persist a partial change to the active run's full state + broadcast.
  const commitRun = useCallback(
    (partial: Partial<RunState>) => {
      if (!run) return;
      const runId = run.id;
      const next: RunState = {
        actualStarts: partial.actualStarts ?? run.actualStarts,
        skippedIds: partial.skippedIds ?? run.skippedIds,
        endedAtIso: 'endedAtIso' in partial ? partial.endedAtIso : run.endedAtIso,
      };
      setPlan(prev => {
        const t = prev.runs[runId];
        if (!t) return prev;
        return {
          ...prev,
          runs: { ...prev.runs, [runId]: { ...t, ...next } },
        };
      });
      if (demo) return; // demo mode: local state only — never persist or broadcast
      savingRef.current = true;
      void saveRunAction(runId, next).finally(() => { savingRef.current = false; });
    },
    [run, demo],
  );

  const onNext = useCallback(() => {
    if (!run || run.endedAtIso) return; // already ended
    // On the last cueable item, Next ENDS the service (locks the time) and jumps
    // to the next service tab.
    if (isLastCue(run.actualStarts, runItems, run.skippedIds)) {
      commitRun({ endedAtIso: new Date().toISOString() });
      const i = runIds.indexOf(run.id);
      const nextId = runIds[i + 1];
      if (nextId) { setActiveRunId(nextId); setEditingId(null); }
      return;
    }
    commitRun({ actualStarts: nextCue(run.actualStarts, runItems, Date.now(), run.skippedIds) });
  }, [run, runItems, runIds, commitRun]);

  const onBack = useCallback(() => {
    if (!run) return;
    if (run.endedAtIso) { commitRun({ endedAtIso: undefined }); return; } // reopen
    commitRun({ actualStarts: backCue(run.actualStarts, runItems) });
  }, [run, runItems, commitRun]);

  const onJump = useCallback((itemId: string) => {
    if (run) commitRun({ actualStarts: jumpCut(run.actualStarts, itemId, Date.now()) });
  }, [run, commitRun]);

  const onNudge = useCallback((itemId: string, deltaSecs: number) => {
    if (run) commitRun({ actualStarts: nudgeActualStart(run.actualStarts, itemId, deltaSecs) });
  }, [run, commitRun]);

  const onClear = useCallback((itemId: string) => {
    if (run) commitRun({ actualStarts: clearActualStart(run.actualStarts, itemId) });
  }, [run, commitRun]);

  const onToggleSkip = useCallback((itemId: string) => {
    if (!run) return;
    // Skipping also un-cues the item if it had been started.
    commitRun({
      skippedIds: toggleSkip(run.skippedIds, itemId),
      actualStarts: clearActualStart(run.actualStarts, itemId),
    });
  }, [run, commitRun]);

  const onSkipNext = useCallback(() => {
    if (!run || !comp) return;
    const target = comp.nextCueableIndex >= 0 ? comp.rows[comp.nextCueableIndex] : null;
    if (target) onToggleSkip(target.item.id);
  }, [run, comp, onToggleSkip]);

  const onEditTime = useCallback((row: ComputedRow, value: string) => {
    if (!run) return;
    const base = row.actualStartMs ?? Date.now();
    const ms = fromTimeInputValue(base, value);
    if (ms === null) return;
    commitRun({ actualStarts: setActualStart(run.actualStarts, row.item.id, new Date(ms).toISOString()) });
  }, [run, commitRun]);

  const onResetRun = useCallback(() => {
    if (run && window.confirm(`Reset all cue times, skips, and end for ${run.label}? This cannot be undone.`)) {
      commitRun({ actualStarts: {}, skippedIds: [], endedAtIso: undefined });
    }
  }, [run, commitRun]);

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
    plan, runIds, activeRunId: effectiveRunId, onSelectRun, run, comp, nowMs, mounted,
    onNext, onBack, onJump, onNudge, onClear, onEditTime, onResetRun,
    onToggleSkip, onSkipNext, editingId, setEditingId,
    showPhase, countdownToMs, liveShow, demo,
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
        const ended = !!r.endedAtIso;
        return (
          <button
            key={id}
            onClick={() => onSelectRun(id)}
            className={`${big ? 'px-5 py-2 text-base' : 'px-4 py-3 text-sm'} font-medium border-b-2 whitespace-nowrap transition-colors ${
              active ? 'border-cyan-400 text-white' : 'border-transparent text-zinc-500 hover:text-zinc-300'
            }`}
          >
            {r.label}{ended && <span className="ml-1.5 text-emerald-500" title="Service ended">✓</span>}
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
  const ended = comp.ended;
  const willEnd = !ended && comp.currentIndex >= 0 && comp.nextCueableIndex < 0;
  const drift = comp.serviceDriftSecs;
  const driftCls = drift > 0 ? 'text-red-400' : drift < 0 ? 'text-emerald-400' : 'text-zinc-400';

  const nextLabel = ended
    ? 'Service Ended'
    : comp.currentIndex < 0
      ? 'Start Service →'
      : willEnd
        ? 'End Service ⏹'
        : 'Next →';
  const backLabel = ended ? '↩ Reopen' : '← Back';
  const backDisabled = !ended && comp.currentIndex < 0;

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
          <Link href="/live/plans" className="text-xs font-medium text-zinc-300 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors">Plans ↗</Link>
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
        <section className={`bg-zinc-900 border rounded-2xl p-6 ${ended ? 'border-emerald-800' : 'border-zinc-800'}`}>
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="min-w-0">
              <div className="text-zinc-500 text-[10px] uppercase tracking-widest mb-1">
                {ended ? 'Service Complete' : current ? 'On Air' : 'Not started'}
              </div>
              <div className="text-white font-bold text-2xl leading-tight truncate">
                {ended ? 'Service ended' : current ? current.item.title : 'Service has not begun'}
              </div>
              {ended && comp.endedAtMs !== null && (
                <div className="text-emerald-400 text-sm mt-1 font-mono">Ended {formatClock(comp.endedAtMs, true)} (locked)</div>
              )}
              {!ended && current && (
                <div className="text-zinc-400 text-sm mt-1 font-mono">
                  Started {formatClock(current.actualStartMs, true)} · allotted {formatDuration(current.item.allottedSecs)}
                </div>
              )}
              {!ended && current?.item.leader && (
                <div className="text-cyan-300 text-sm mt-1">♪ {current.item.leader}</div>
              )}
              {!ended && current?.item.note && (
                <div className="text-zinc-400 text-sm mt-1 italic line-clamp-2">{current.item.note}</div>
              )}
            </div>
            {!ended && current && (
              <div className="text-right">
                <div className="text-zinc-500 text-[10px] uppercase tracking-widest">Elapsed</div>
                <div className="text-white font-mono text-3xl font-bold tabular-nums">{mounted ? formatDuration(current.elapsedSecs ?? 0) : '—'}</div>
                <div className="text-zinc-600 text-xs font-mono">/ {formatDuration(current.item.allottedSecs)}</div>
              </div>
            )}
          </div>

          {!ended && current && (
            <div className="mt-4 h-2 rounded-full bg-zinc-800 overflow-hidden">
              <div
                className={`h-full rounded-full transition-[width] duration-500 ${(current.elapsedSecs ?? 0) > current.item.allottedSecs ? 'bg-red-500' : 'bg-cyan-500'}`}
                style={{ width: `${Math.min(100, ((current.elapsedSecs ?? 0) / Math.max(1, current.item.allottedSecs)) * 100)}%` }}
              />
            </div>
          )}

          <div className="mt-5 flex items-center gap-3">
            <button onClick={p.onBack} disabled={backDisabled} className="flex-1 py-4 rounded-xl bg-zinc-800 text-white font-semibold text-lg hover:bg-zinc-700 active:bg-zinc-600 disabled:opacity-30 disabled:cursor-not-allowed transition-colors">{backLabel}</button>
            {!ended && comp.currentIndex >= 0 && !willEnd && (
              <button onClick={p.onSkipNext} className="px-5 py-4 rounded-xl bg-amber-900/60 text-amber-200 font-semibold hover:bg-amber-900 transition-colors" title="Skip the next item">Skip next</button>
            )}
            <button onClick={p.onNext} disabled={ended} className={`flex-[2] py-4 rounded-xl text-white font-bold text-lg disabled:opacity-30 disabled:cursor-not-allowed transition-colors ${willEnd ? 'bg-emerald-700 hover:bg-emerald-600 active:bg-emerald-800' : 'bg-cyan-600 hover:bg-cyan-500 active:bg-cyan-700'}`}>{nextLabel}</button>
          </div>
        </section>

        {/* Rundown */}
        <section className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
          <div className="px-6 py-3 border-b border-zinc-800 flex items-center justify-between">
            <h2 className="text-white font-semibold text-sm tracking-widest uppercase">Rundown</h2>
            <span className="text-zinc-500 text-xs font-mono">
              {comp.startedCount}/{comp.cueableCount} done · total {formatDuration(comp.totalAllottedSecs)}
              {comp.projectedEndMs !== null && <> · {ended ? 'ended' : 'ends'} ~{formatClock(comp.projectedEndMs)}</>}
            </span>
          </div>
          <ul>
            {comp.rows.map(row => {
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
              const isSkipped = row.status === 'skipped';
              const isEditing = editingId === row.item.id;
              const rowBg = isCurrent ? 'bg-cyan-950/40' : isSkipped ? 'bg-amber-950/20' : 'bg-transparent';
              const titleCls = isSkipped ? 'text-zinc-500 line-through' : row.status === 'upcoming' ? 'text-zinc-300' : 'text-white';
              return (
                <li key={row.item.id} className={`border-b border-zinc-800/70 last:border-0 ${rowBg} ${isCurrent ? 'ring-1 ring-inset ring-cyan-500/40' : ''}`}>
                  <div className="flex items-center gap-3 px-4 py-3">
                    <button onClick={() => p.onJump(row.item.id)} className="flex items-center gap-3 flex-1 min-w-0 text-left group" title="Click to cue this item now (jump cut)">
                      <span className="w-6 text-center text-zinc-600 font-mono text-xs shrink-0">{row.index + 1}</span>
                      <span className="min-w-0">
                        <span className={`block font-medium truncate ${titleCls}`}>
                          {row.item.title || <span className="italic text-zinc-600">untitled</span>}
                          {isCurrent && <span className="ml-2 text-cyan-400 text-xs font-bold">● LIVE</span>}
                          {isSkipped && <span className="ml-2 text-amber-500 text-xs font-bold">SKIPPED</span>}
                          {row.item.leader && <span className="ml-2 text-cyan-300/80 text-xs font-normal">♪ {row.item.leader}</span>}
                        </span>
                        <span className="block text-zinc-600 text-xs font-mono">
                          {row.item.header ? `${row.item.header} · ` : ''}{formatDuration(row.item.allottedSecs)}
                          {row.actualDurationSecs !== null && !isSkipped && (
                            <span className={row.actualDurationSecs > row.item.allottedSecs ? 'text-red-400/80' : 'text-emerald-400/70'}> · ran {formatDuration(row.actualDurationSecs)}</span>
                          )}
                          <span className="opacity-0 group-hover:opacity-100 transition-opacity"> · jump cut</span>
                        </span>
                        {row.item.note && <span className="block text-zinc-600 text-xs italic truncate">{row.item.note}</span>}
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
                    <div className="flex items-center gap-1 shrink-0 w-[176px] justify-end">
                      <button onClick={() => p.onToggleSkip(row.item.id)} className={`text-xs font-mono px-1.5 py-1 rounded border transition-colors ${isSkipped ? 'border-amber-700 bg-amber-900/40 text-amber-200' : 'border-zinc-700 text-zinc-400 hover:bg-zinc-800'}`} title={isSkipped ? 'Un-skip this item' : 'Skip this item'}>{isSkipped ? 'unskip' : 'skip'}</button>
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
          Click a row to <strong>jump-cut</strong>. <strong>Skip</strong> marks an item we&apos;re not doing.
          On the last item, <strong>Next</strong> ends the service (locks the time) and jumps to the next service —
          <strong> Back</strong> reopens it. Edit an <strong>actual</strong> time or use ±15s to retrofit. Everything
          syncs live to the show view and all browsers.
        </p>
      </main>
    </div>
  );
}

// ─── SHOW view (presenter: previous / current / next + timers + transport) ───────

function bigCountdown(secs: number): string {
  const neg = secs < 0;
  const base = formatDuration(Math.abs(secs));
  return neg ? `-${base}` : base;
}

/** Show-view header (clock) — shared by the countdown + live layouts. */
function ShowHeader({ p, mounted, nowMs }: { p: ViewProps; mounted: boolean; nowMs: number }) {
  const drift = p.comp.serviceDriftSecs;
  const driftCls = drift > 0 ? 'text-red-400' : drift < 0 ? 'text-emerald-400' : 'text-zinc-500';
  return (
    <header className="flex items-center justify-between px-8 py-3 bg-black/70 backdrop-blur border-b border-white/10">
      <div className="flex items-center gap-4">
        <RunTabs plan={p.plan} runIds={p.runIds} activeRunId={p.activeRunId} onSelectRun={p.onSelectRun} big />
        {p.demo && <span className="text-amber-300 text-xs font-bold uppercase tracking-widest border border-amber-700/60 bg-amber-900/30 rounded-md px-2 py-1">Demo</span>}
      </div>
      <div className="flex items-center gap-8">
        <div className="text-right">
          <div className="text-zinc-500 text-xs uppercase tracking-widest">Clock</div>
          <div className="font-mono text-2xl font-bold tabular-nums">{mounted ? formatClock(nowMs) : '—'}</div>
        </div>
        {p.showPhase === 'live' && (
          <div className="text-right">
            <div className="text-zinc-500 text-xs uppercase tracking-widest">Drift</div>
            <div className={`font-mono text-2xl font-bold tabular-nums ${driftCls}`}>{formatSignedSecs(drift)}</div>
          </div>
        )}
        <Link href="/live" className="text-xs font-medium text-zinc-500 hover:text-white border border-white/15 px-3 py-1.5 rounded-lg transition-colors">Operator ↗</Link>
      </div>
    </header>
  );
}

/** Auto-hide chrome (header/controls) after idle, like a video player. */
function useAutoHideChrome(idleMs = 2500): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const arm = () => { clearTimeout(t); t = setTimeout(() => setVisible(false), idleMs); };
    const show = () => { setVisible(true); arm(); };
    arm(); // start the hide timer without a synchronous setState
    window.addEventListener('pointermove', show);
    window.addEventListener('pointerdown', show);
    window.addEventListener('keydown', show);
    return () => {
      clearTimeout(t);
      window.removeEventListener('pointermove', show);
      window.removeEventListener('pointerdown', show);
      window.removeEventListener('keydown', show);
    };
  }, [idleMs]);
  return visible;
}

/**
 * Fullscreen show frame: centered content filling the WHOLE screen, with the
 * header + controls as auto-hiding overlays — so by default there's no nav or
 * header, just the centered content. The chrome fades in on pointer/key
 * activity and hides after idle; the cursor hides with it for a clean
 * projected/display output.
 */
function ShowScreen({ top, bottom, gap, children }: {
  top?: ReactNode;
  bottom?: ReactNode;
  gap?: string;
  children: ReactNode;
}) {
  const chrome = useAutoHideChrome();
  return (
    <div className="relative min-h-screen bg-black text-white overflow-hidden" style={{ cursor: chrome ? 'auto' : 'none' }}>
      {/* Mosaic background — same tile art as the monitor boards, blurred and
          darkened so the centered text stays legible. Scaled past the edges so
          the blur doesn't reveal a soft border. */}
      <div
        className="absolute pointer-events-none"
        style={{
          inset: '-40px',
          backgroundImage: "url('/background/LEFT SCREEN.png')",
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          filter: 'blur(22px) brightness(0.4)',
          transform: 'scale(1.08)',
        }}
      />
      {/* Extra darkening veil for consistent contrast. */}
      <div className="absolute inset-0 pointer-events-none bg-black/40" />
      <div
        className="absolute inset-0 flex flex-col items-center justify-center text-center px-[3vw] py-6 w-full"
        style={gap ? { gap } : undefined}
      >
        {children}
      </div>
      {top && (
        <div className={`absolute top-0 inset-x-0 z-10 transition-opacity duration-500 ${chrome ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
          {top}
        </div>
      )}
      {bottom && (
        <div className={`absolute bottom-0 inset-x-0 z-10 transition-opacity duration-500 ${chrome ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
          <div className="bg-gradient-to-t from-black via-black/85 to-transparent pt-10">{bottom}</div>
        </div>
      )}
    </div>
  );
}

/** Pre-service / next-week countdown screen for the show view. */
function ShowCountdown(p: ViewProps) {
  const { run, comp, nowMs, mounted, countdownToMs, showPhase, liveShow } = p;
  const nextWeek = showPhase === 'next-week';
  const secsLeft = countdownToMs !== null ? Math.round((countdownToMs - nowMs) / 1000) : null;
  // First real program item, shown as a "first up" teaser during pre-service.
  const firstItem = comp.rows.find(r => r.cueable && r.status !== 'skipped') ?? null;

  return (
    <ShowScreen
      top={<ShowHeader p={p} mounted={mounted} nowMs={nowMs} />}
      bottom={!nextWeek ? (
        <div className="px-8 py-5 flex justify-center">
          <button onClick={p.onNext} className="px-10 py-5 rounded-2xl bg-cyan-600 hover:bg-cyan-500 text-white font-black text-2xl transition-colors">
            Start {run.label} →
          </button>
        </div>
      ) : undefined}
    >
      <div className="text-zinc-500 uppercase tracking-[0.4em] mb-3" style={{ fontSize: 'clamp(0.9rem, 2.2vw, 1.6rem)' }}>
        {nextWeek ? 'Next Service' : 'Service Starts In'}
      </div>
      {/* Service label — fits width, scaled by upcoming knob. */}
      <FitText fill={0.7} maxPx={120} scale={liveShow.upcomingScale} weight={900} color="#fff" className="mb-2">
        {run.label}
      </FitText>
      {countdownToMs !== null && (
        <div className="text-zinc-400 font-mono mb-6" style={{ fontSize: 'clamp(1.2rem, 3vw, 2.4rem)' }}>
          {nextWeek ? formatDayDate(countdownToMs) : formatClock(countdownToMs)}
        </div>
      )}
      {/* The big countdown — always fits the window width (no more squinting). */}
      <FitText fill={0.92} maxPx={520} scale={liveShow.countdownScale} weight={900} color="#22d3ee" mono>
        {mounted && secsLeft !== null ? formatLongCountdown(secsLeft) : '—'}
      </FitText>
      {!nextWeek && firstItem && (
        <div className="mt-10 w-full max-w-[90vw]">
          <div className="text-zinc-600 uppercase tracking-[0.3em] mb-1" style={{ fontSize: 'clamp(0.8rem, 1.6vw, 1.2rem)' }}>First up</div>
          <FitText fill={0.8} maxPx={90} scale={liveShow.upcomingScale} weight={700} color="#e4e4e7">
            {firstItem.item.title || 'Untitled'}
            {firstItem.item.leader ? `  ·  ♪ ${firstItem.item.leader}` : ''}
          </FitText>
        </div>
      )}
    </ShowScreen>
  );
}

function ShowView(p: ViewProps) {
  const { comp, nowMs, mounted, run, liveShow } = p;

  // Pre-service and next-week phases render the big countdown instead of the
  // rundown. (Auto-selected upstream; recomputes the instant a run starts/ends.)
  if (p.showPhase !== 'live') return <ShowCountdown {...p} />;

  const idx = comp.currentIndex;
  const ended = comp.ended;
  const current = idx >= 0 ? comp.rows[idx] : null;
  // Previous / next CUEABLE program items — headers and skips excluded.
  const next = comp.nextCueableIndex >= 0 ? comp.rows[comp.nextCueableIndex] ?? null : null;
  let prev: ComputedRow | null = null;
  for (let i = idx - 1; i >= 0; i--) {
    const r = comp.rows[i];
    if (r?.cueable && r.status !== 'skipped') { prev = r; break; }
  }

  const allotted = current?.item.allottedSecs ?? 0;
  const elapsed = current?.elapsedSecs ?? 0;
  const remaining = allotted - elapsed;
  const over = remaining < 0;
  const pct = allotted > 0 ? Math.min(100, (elapsed / allotted) * 100) : 0;

  const willEnd = !ended && idx >= 0 && comp.nextCueableIndex < 0;

  return (
    <ShowScreen
      top={<ShowHeader p={p} mounted={mounted} nowMs={nowMs} />}
      gap={`${1.25 * liveShow.gapScale}rem`}
      bottom={
        <div className="px-6 py-4 flex flex-col gap-3">
          {/* Transport — advance directly from the show view */}
          <div className="w-full max-w-3xl mx-auto flex items-center gap-3">
            <button onClick={p.onBack} className="flex-1 py-5 rounded-2xl bg-white/5 border border-white/10 text-white font-semibold text-xl hover:bg-white/10 transition-colors">
              {ended ? '↩ Reopen' : '← Back'}
            </button>
            {!ended && idx >= 0 && !willEnd && (
              <button onClick={p.onSkipNext} className="px-6 py-5 rounded-2xl bg-amber-900/50 border border-amber-700/50 text-amber-200 font-semibold text-lg hover:bg-amber-900 transition-colors">Skip next</button>
            )}
            <button onClick={p.onNext} disabled={ended} className={`flex-[2] py-5 rounded-2xl text-white font-black text-2xl disabled:opacity-30 transition-colors ${willEnd ? 'bg-emerald-700 hover:bg-emerald-600' : 'bg-cyan-600 hover:bg-cyan-500'}`}>
              {ended ? 'Ended' : idx < 0 ? 'Start →' : willEnd ? 'End ⏹' : 'Next →'}
            </button>
          </div>
          <div className="w-full max-w-3xl mx-auto flex items-center justify-between text-center">
            <div>
              <div className="text-zinc-600 text-xs uppercase tracking-widest">Service total</div>
              <div className="font-mono text-xl font-bold tabular-nums">{formatDuration(comp.totalAllottedSecs)}</div>
            </div>
            <div>
              <div className="text-zinc-600 text-xs uppercase tracking-widest">Items done</div>
              <div className="font-mono text-xl font-bold tabular-nums">{comp.startedCount} / {comp.cueableCount}</div>
            </div>
            <div>
              <div className="text-zinc-600 text-xs uppercase tracking-widest">{ended ? 'Ended' : 'Projected end'}</div>
              <div className="font-mono text-xl font-bold tabular-nums">{comp.projectedEndMs !== null ? formatClock(comp.projectedEndMs) : '—'}</div>
            </div>
          </div>
        </div>
      }
    >
        {/* Previous */}
        <div className="w-full text-center" style={{ maxWidth: `${liveShow.contentWidthPct}vw` }}>
          <div className="text-zinc-600 text-sm uppercase tracking-[0.3em] mb-1">Previous</div>
          <FitText fill={0.55} maxPx={44} scale={liveShow.upcomingScale} weight={600} color="#71717a">
            {prev ? (prev.item.title || 'Untitled') : '—'}
          </FitText>
        </div>

        {/* Current — dominant */}
        <div className={`w-full text-center rounded-3xl border px-[3vw] py-8 ${ended ? 'border-emerald-700/60 bg-emerald-950/20' : 'border-white/10 bg-white/[0.03]'}`} style={{ maxWidth: `${liveShow.contentWidthPct}vw` }}>
          <div className={`text-sm uppercase tracking-[0.3em] mb-3 font-bold ${ended ? 'text-emerald-400' : 'text-cyan-400'}`}>
            {ended ? '✓ Service Complete' : current ? '● On Now' : 'Standing By'}
          </div>
          <FitText fill={0.92} maxPx={200} scale={liveShow.currentScale} weight={900} color="#fff">
            {ended ? run.label : current ? (current.item.title || 'Untitled') : run.label}
          </FitText>

          {!ended && current && (
            <>
              {current.item.leader && (
                <FitText fill={0.5} maxPx={56} scale={liveShow.currentScale} weight={700} color="#67e8f9" className="mt-2">
                  ♪ {current.item.leader}
                </FitText>
              )}
              <FitText fill={0.8} maxPx={360} scale={liveShow.currentScale} weight={900} color={over ? '#ef4444' : '#fff'} mono>
                {mounted ? bigCountdown(remaining) : '—'}
              </FitText>
              <div className="mt-3 text-zinc-400 text-xl font-mono">
                {over ? 'over by ' : 'remaining · '}{mounted ? formatDuration(elapsed) : '0:00'} of {formatDuration(allotted)}
              </div>
              <div className="mt-6 h-3 max-w-3xl mx-auto rounded-full bg-white/10 overflow-hidden">
                <div className={`h-full rounded-full transition-[width] duration-500 ${over ? 'bg-red-500' : 'bg-cyan-500'}`} style={{ width: `${pct}%` }} />
              </div>
              {current.item.note && <div className="mt-5 text-zinc-400 text-lg italic max-w-3xl mx-auto line-clamp-2">{current.item.note}</div>}
            </>
          )}

          {ended && comp.endedAtMs !== null && (
            <div className="mt-6 text-emerald-400 text-2xl font-mono">Ended {formatClock(comp.endedAtMs, true)}</div>
          )}
        </div>

        {/* Next — upcoming, enlarged */}
        <div className="w-full text-center" style={{ maxWidth: `${liveShow.contentWidthPct}vw` }}>
          <div className="text-zinc-600 text-sm uppercase tracking-[0.3em] mb-1">Next</div>
          <FitText fill={0.75} maxPx={80} scale={liveShow.upcomingScale} weight={700} color="#d4d4d8">
            {ended ? '— End of service —' : next ? (next.item.title || 'Untitled') : '— Last item —'}
          </FitText>
          {!ended && next && (
            <div className="text-zinc-500 text-xl font-mono mt-1">
              {formatDuration(next.item.allottedSecs)}{next.item.leader ? ` · ♪ ${next.item.leader}` : ''}
            </div>
          )}
        </div>

    </ShowScreen>
  );
}
