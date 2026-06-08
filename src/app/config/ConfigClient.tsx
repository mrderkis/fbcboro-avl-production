'use client';

import { useState, useEffect, useRef, useCallback, useTransition } from 'react';
import Link from 'next/link';
import { saveUiConfigAction, resetUiConfigAction } from '@/app/actions/uiConfig';
import {
  DEFAULT_UI_CONFIG,
  type UiConfig,
  type UiConfigSection,
  type MonitorUiConfig,
} from '@/config/uiDefaults';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface StageCardRef {
  rfKey: string;
  name: string;
  position: string;
}

interface Props {
  initialConfig: UiConfig;
  stageCards: StageCardRef[];
}

type TabId = 'monitor1' | 'monitor2' | 'stage' | 'people' | 'liveShow';

const TABS: { id: TabId; label: string }[] = [
  { id: 'monitor1', label: 'Monitor 1' },
  { id: 'monitor2', label: 'Monitor 2' },
  { id: 'stage',    label: 'Stage Layout' },
  { id: 'people',   label: 'People Photos' },
  { id: 'liveShow', label: 'Live Show' },
];

// ─── Toast ─────────────────────────────────────────────────────────────────────

interface Toast { id: number; msg: string; ok: boolean }

function useToast() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const counter = useRef(0);
  const push = useCallback((msg: string, ok: boolean) => {
    const id = ++counter.current;
    setToasts(p => [...p, { id, msg, ok }]);
    setTimeout(() => setToasts(p => p.filter(t => t.id !== id)), 3500);
  }, []);
  return { toasts, push };
}

// ─── Reusable slider control with its own reset-to-default ──────────────────────

function Slider({
  label, value, min, max, step, unit, defaultValue, onChange, format,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  defaultValue: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}) {
  const isDefault = Math.abs(value - defaultValue) < step / 2;
  const display = format ? format(value) : `${value}${unit ?? ''}`;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <span className="text-zinc-300 text-sm">{label}</span>
        <div className="flex items-center gap-2">
          <span className="text-white text-sm font-mono tabular-nums">{display}</span>
          <button
            onClick={() => onChange(defaultValue)}
            disabled={isDefault}
            title="Reset this control to default"
            className="text-xs text-zinc-500 hover:text-cyan-400 disabled:opacity-30 disabled:hover:text-zinc-500 transition-colors"
          >
            ↺
          </button>
        </div>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={e => onChange(parseFloat(e.target.value))}
        className="w-full accent-cyan-500"
      />
    </div>
  );
}

// ─── Section wrapper with reset button ──────────────────────────────────────────

function Section({
  title, onReset, resetDisabled, children,
}: {
  title: string;
  onReset: () => void;
  resetDisabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6">
      <div className="flex items-center justify-between mb-5 border-b border-zinc-800 pb-3">
        <h2 className="text-white font-semibold text-sm tracking-widest uppercase">{title}</h2>
        <button
          onClick={onReset}
          disabled={resetDisabled}
          className="text-xs font-medium px-3 py-1.5 rounded-lg border border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          Reset to default
        </button>
      </div>
      {children}
    </section>
  );
}

// ─── Monitor tab body ───────────────────────────────────────────────────────────

function MonitorTab({
  cfg, def, onChange,
}: {
  cfg: MonitorUiConfig;
  def: MonitorUiConfig;
  onChange: (patch: Partial<MonitorUiConfig>) => void;
}) {
  return (
    <div className="flex flex-col gap-6">
      <Slider
        label="Card width"
        value={cfg.cardWidthPx} min={120} max={300} step={1} unit=" px"
        defaultValue={def.cardWidthPx}
        onChange={v => onChange({ cardWidthPx: v })}
      />
      <Slider
        label="Background zoom"
        value={cfg.bgScale} min={0.5} max={2.5} step={0.01}
        defaultValue={def.bgScale}
        onChange={v => onChange({ bgScale: v })}
        format={v => `${v.toFixed(2)}×`}
      />
      <Slider
        label="Background X offset"
        value={cfg.bgOffsetXPct} min={-50} max={50} step={1} unit=" %"
        defaultValue={def.bgOffsetXPct}
        onChange={v => onChange({ bgOffsetXPct: v })}
      />
      <Slider
        label="Background Y offset"
        value={cfg.bgOffsetYPct} min={-50} max={50} step={1} unit=" %"
        defaultValue={def.bgOffsetYPct}
        onChange={v => onChange({ bgOffsetYPct: v })}
      />
      <p className="text-zinc-600 text-xs">
        Card width drives every size inside the card (ring, sparkline, text). The
        background zoom/offset reframes the screen artwork behind the cards.
      </p>
    </div>
  );
}

// ─── Main component ──────────────────────────────────────────────────────────────

export function ConfigClient({ initialConfig, stageCards }: Props) {
  const { toasts, push } = useToast();
  const [tab, setTab] = useState<TabId>('monitor1');
  const [config, setConfig] = useState<UiConfig>(initialConfig);
  const [, startTransition] = useTransition();

  // Debounced auto-save: edits write to disk + broadcast over the socket so all
  // open browsers (monitors, stage plot) update in real time.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleSave = useCallback((next: UiConfig) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      startTransition(async () => {
        const r = await saveUiConfigAction(next);
        if (!r.success) push(r.error ?? 'Save failed', false);
      });
    }, 350);
  }, [push]);

  // Commit a new config to local state and queue the broadcast/save.
  const commit = useCallback((next: UiConfig) => {
    setConfig(next);
    scheduleSave(next);
  }, [scheduleSave]);

  // Keep this editor in sync if another browser edits the config.
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('config:update', (incoming: UiConfig) => {
        // Ignore the echo of our own in-flight save.
        if (saveTimer.current) return;
        setConfig(incoming);
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  const patchMonitor = (key: 'monitor1' | 'monitor2', patch: Partial<MonitorUiConfig>) =>
    commit({ ...config, [key]: { ...config[key], ...patch } });

  const patchStage = (patch: Partial<UiConfig['stage']>) =>
    commit({ ...config, stage: { ...config.stage, ...patch } });

  const setCardOverride = (rfKey: string, scale: number | null) => {
    const overrides = { ...config.stage.cardOverrides };
    if (scale === null) delete overrides[rfKey];
    else overrides[rfKey] = { scale };
    patchStage({ cardOverrides: overrides });
  };

  const handleReset = (section: UiConfigSection) => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    startTransition(async () => {
      const r = await resetUiConfigAction(section);
      if (r.success && r.config) {
        setConfig(r.config);
        push(`${section} reset to default.`, true);
      } else {
        push(r.error ?? 'Reset failed', false);
      }
    });
  };

  const handleResetAll = () => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    startTransition(async () => {
      const r = await resetUiConfigAction('all');
      if (r.success && r.config) {
        setConfig(r.config);
        push('Everything reset to default.', true);
      } else {
        push(r.error ?? 'Reset failed', false);
      }
    });
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-white">
      {/* Header */}
      <header className="sticky top-0 z-20 bg-zinc-950/90 backdrop-blur border-b border-zinc-800 px-6 py-4 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-white font-bold text-lg tracking-tight">DISPLAY CONFIG</h1>
          <p className="text-zinc-500 text-xs mt-0.5">Live sizing &amp; layout — changes apply to every screen instantly</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleResetAll}
            className="text-xs font-medium text-zinc-400 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors"
          >
            Reset everything
          </button>
          <Link
            href="/"
            className="text-xs font-medium text-zinc-400 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors"
          >
            ← Home
          </Link>
        </div>
      </header>

      {/* Tab bar */}
      <div className="sticky top-[69px] z-10 bg-zinc-950/90 backdrop-blur border-b border-zinc-800 px-6">
        <div className="max-w-3xl mx-auto flex gap-1 overflow-x-auto whitespace-nowrap">
          {TABS.map(t => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-4 py-3 text-sm font-medium border-b-2 whitespace-nowrap transition-colors ${
                tab === t.id
                  ? 'border-cyan-400 text-white'
                  : 'border-transparent text-zinc-500 hover:text-zinc-300'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <main className="max-w-3xl mx-auto px-6 py-8 flex flex-col gap-6">
        {tab === 'monitor1' && (
          <Section title="Monitor 1 — Left Screen" onReset={() => handleReset('monitor1')}>
            <MonitorTab
              cfg={config.monitor1}
              def={DEFAULT_UI_CONFIG.monitor1}
              onChange={patch => patchMonitor('monitor1', patch)}
            />
          </Section>
        )}

        {tab === 'monitor2' && (
          <Section title="Monitor 2 — Right Screen" onReset={() => handleReset('monitor2')}>
            <MonitorTab
              cfg={config.monitor2}
              def={DEFAULT_UI_CONFIG.monitor2}
              onChange={patch => patchMonitor('monitor2', patch)}
            />
          </Section>
        )}

        {tab === 'stage' && (
          <>
            <Section title="Stage Layout — Global" onReset={() => handleReset('stage')}>
              <div className="flex flex-col gap-6">
                <Slider
                  label="Card size (all cards)"
                  value={config.stage.cardScale} min={0.5} max={2.5} step={0.05}
                  defaultValue={DEFAULT_UI_CONFIG.stage.cardScale}
                  onChange={v => patchStage({ cardScale: v })}
                  format={v => `${v.toFixed(2)}×`}
                />
                <Slider
                  label="Background zoom"
                  value={config.stage.bgScale} min={0.5} max={2.5} step={0.01}
                  defaultValue={DEFAULT_UI_CONFIG.stage.bgScale}
                  onChange={v => patchStage({ bgScale: v })}
                  format={v => `${v.toFixed(2)}×`}
                />
                <p className="text-zinc-600 text-xs">
                  &ldquo;Reset to default&rdquo; here also clears every per-card override below.
                </p>
              </div>
            </Section>

            <section className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6">
              <h2 className="text-white font-semibold text-sm tracking-widest uppercase mb-1 border-b border-zinc-800 pb-3">
                Stage Layout — Per-Card Size
              </h2>
              <p className="text-zinc-600 text-xs mt-3 mb-4">
                Override an individual card&apos;s size. Cards with no override use the
                global size above. Use ↺ to clear a card back to the global default.
              </p>
              {stageCards.length === 0 ? (
                <p className="text-zinc-600 text-sm italic">
                  No mic-assigned cards in the current plan yet.
                </p>
              ) : (
                <div className="flex flex-col gap-5">
                  {stageCards.map(card => {
                    const override = config.stage.cardOverrides[card.rfKey]?.scale;
                    const value = override ?? config.stage.cardScale;
                    const hasOverride = override != null;
                    return (
                      <div key={card.rfKey} className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between">
                          <span className="text-zinc-300 text-sm">
                            <span className="font-mono text-cyan-400">{card.rfKey}</span>
                            <span className="text-zinc-500"> · {card.name || card.position}</span>
                          </span>
                          <div className="flex items-center gap-2">
                            <span className={`text-sm font-mono tabular-nums ${hasOverride ? 'text-white' : 'text-zinc-500'}`}>
                              {value.toFixed(2)}×{hasOverride ? '' : ' (global)'}
                            </span>
                            <button
                              onClick={() => setCardOverride(card.rfKey, null)}
                              disabled={!hasOverride}
                              title="Clear override (use global size)"
                              className="text-xs text-zinc-500 hover:text-cyan-400 disabled:opacity-30 disabled:hover:text-zinc-500 transition-colors"
                            >
                              ↺
                            </button>
                          </div>
                        </div>
                        <input
                          type="range"
                          min={0.5} max={2.5} step={0.05}
                          value={value}
                          onChange={e => setCardOverride(card.rfKey, parseFloat(e.target.value))}
                          className="w-full accent-cyan-500"
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}

        {tab === 'people' && (
          <Section title="People Photos" onReset={() => handleReset('people')}>
            <div className="flex flex-col gap-6">
              <Slider
                label="Photo zoom (all photos)"
                value={config.people.photoScale} min={0.5} max={2.5} step={0.05}
                defaultValue={DEFAULT_UI_CONFIG.people.photoScale}
                onChange={v => commit({ ...config, people: { ...config.people, photoScale: v } })}
                format={v => `${v.toFixed(2)}×`}
              />
              <p className="text-zinc-600 text-xs">
                Applies the same zoom to every person photo on the monitor cards and
                the stage-layout cards.
              </p>
            </div>
          </Section>
        )}

        {tab === 'liveShow' && (
          <Section title="Live Show — Presenter Screen" onReset={() => handleReset('liveShow')}>
            <div className="flex flex-col gap-6">
              <Slider
                label="Countdown size"
                value={config.liveShow.countdownScale} min={0.5} max={2} step={0.05}
                defaultValue={DEFAULT_UI_CONFIG.liveShow.countdownScale}
                onChange={v => commit({ ...config, liveShow: { ...config.liveShow, countdownScale: v } })}
                format={v => `${v.toFixed(2)}×`}
              />
              <Slider
                label="Current item size"
                value={config.liveShow.currentScale} min={0.5} max={2} step={0.05}
                defaultValue={DEFAULT_UI_CONFIG.liveShow.currentScale}
                onChange={v => commit({ ...config, liveShow: { ...config.liveShow, currentScale: v } })}
                format={v => `${v.toFixed(2)}×`}
              />
              <Slider
                label="Upcoming info size"
                value={config.liveShow.upcomingScale} min={0.5} max={2} step={0.05}
                defaultValue={DEFAULT_UI_CONFIG.liveShow.upcomingScale}
                onChange={v => commit({ ...config, liveShow: { ...config.liveShow, upcomingScale: v } })}
                format={v => `${v.toFixed(2)}×`}
              />
              <Slider
                label="Vertical spacing"
                value={config.liveShow.gapScale} min={0.25} max={3} step={0.05}
                defaultValue={DEFAULT_UI_CONFIG.liveShow.gapScale}
                onChange={v => commit({ ...config, liveShow: { ...config.liveShow, gapScale: v } })}
                format={v => `${v.toFixed(2)}×`}
              />
              <Slider
                label="Content width"
                value={config.liveShow.contentWidthPct} min={50} max={100} step={1} unit=" %"
                defaultValue={DEFAULT_UI_CONFIG.liveShow.contentWidthPct}
                onChange={v => commit({ ...config, liveShow: { ...config.liveShow, contentWidthPct: v } })}
              />
              <p className="text-zinc-600 text-xs">
                Tip: preview live at <code className="text-cyan-400">/live/show/demo</code>.{' '}
                The <code className="text-cyan-400">/live/show</code> text auto-fits the window width;
                these nudge each zone bigger or smaller on top of that. Changes apply live.
              </p>
            </div>
          </Section>
        )}
      </main>

      {/* Toast stack */}
      <div className="fixed bottom-6 right-6 flex flex-col gap-2 z-50 pointer-events-none">
        {toasts.map(t => (
          <div
            key={t.id}
            className={`px-4 py-3 rounded-xl text-sm font-medium shadow-xl transition-all border ${
              t.ok
                ? 'bg-emerald-950 border-emerald-800 text-emerald-300'
                : 'bg-red-950 border-red-800 text-red-300'
            }`}
          >
            {t.ok ? '✓ ' : '✕ '}{t.msg}
          </div>
        ))}
      </div>
    </div>
  );
}
