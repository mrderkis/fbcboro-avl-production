'use client';

import { useState, useEffect, useRef, useTransition, useCallback } from 'react';
import Link from 'next/link';
import { syncAction } from '@/app/actions/pco';
import {
  savePcoSettingsAction,
  saveReceiversAction,
  saveMonitorLayoutAction,
  testConnectionAction,
  getHeartbeatAction,
} from '@/app/actions/settings';
import type { AppSettings, ReceiverConfig } from '@/lib/settings';

// ─── Types ─────────────────────────────────────────────────────────────────────

interface HeartbeatEntry { ip: string; lastSeen: number; isAlive: boolean }

interface Props {
  initial: AppSettings;
  lastSynced: string;
}

// ─── Small utilities ───────────────────────────────────────────────────────────

const ALL_RF_KEYS = ['RF1','RF2','RF3','RF4','RF5','RF6','RF7','RF8','RF9','RF10','RF11','RF12','MC1','MC2','MC3','ACOUSTIC'];

function timeAgo(ms: number): string {
  const secs = Math.floor((Date.now() - ms) / 1000);
  if (secs < 5)  return 'just now';
  if (secs < 60) return `${secs}s ago`;
  return `${Math.floor(secs / 60)}m ago`;
}

// ─── Section wrapper ───────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6">
      <h2 className="text-white font-semibold text-sm tracking-widest uppercase mb-5 border-b border-zinc-800 pb-3">
        {title}
      </h2>
      {children}
    </section>
  );
}

// ─── Toast ─────────────────────────────────────────────────────────────────────

interface Toast { id: number; msg: string; ok: boolean }

function useToast() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((msg: string, ok: boolean) => {
    const id = Date.now();
    setToasts(p => [...p, { id, msg, ok }]);
    setTimeout(() => setToasts(p => p.filter(t => t.id !== id)), 4000);
  }, []);
  return { toasts, push };
}

// ─── Main component ────────────────────────────────────────────────────────────

export function AdminClient({ initial, lastSynced }: Props) {
  const { toasts, push } = useToast();

  // ── PCO section ──────────────────────────────────────────────────────────────
  const [pcoAppId,       setPcoAppId]       = useState(initial.pcoAppId);
  const [pcoSecret,      setPcoSecret]      = useState(initial.pcoSecret);
  const [serviceTypeId,  setServiceTypeId]  = useState(initial.serviceTypeId);
  const [pcoSaving,      startPcoSave]      = useTransition();
  const [syncing,        startSync]         = useTransition();

  const handleSavePco = useCallback(() => {
    startPcoSave(async () => {
      const r = await savePcoSettingsAction({ pcoAppId, pcoSecret, serviceTypeId });
      push(r.success ? 'PCO settings saved.' : (r.error ?? 'Save failed'), r.success);
    });
  }, [pcoAppId, pcoSecret, serviceTypeId]);

  const handleSync = useCallback(() => {
    startSync(async () => {
      const r = await syncAction();
      push(r.success ? 'PCO sync complete.' : (r.error ?? 'Sync failed'), r.success);
    });
  }, []);

  // ── Receivers section ────────────────────────────────────────────────────────
  const [receivers,    setReceivers]   = useState<ReceiverConfig[]>(initial.receivers);
  const [rxSaving,     startRxSave]   = useTransition();
  const [testResults,  setTestResults] = useState<Record<string, 'testing' | 'online' | 'offline'>>({});

  const addReceiver = () => setReceivers(p => [...p, { ip: '', label: '' }]);
  const removeReceiver = (i: number) => setReceivers(p => p.filter((_, j) => j !== i));
  const updateReceiver = (i: number, field: keyof ReceiverConfig, value: string) =>
    setReceivers(p => p.map((r, j) => j === i ? { ...r, [field]: value } : r));

  const handleTestConnection = async (ip: string) => {
    if (!ip) return;
    setTestResults(p => ({ ...p, [ip]: 'testing' }));
    const r = await testConnectionAction(ip);
    setTestResults(p => ({ ...p, [ip]: r.online ? 'online' : 'offline' }));
    setTimeout(() => setTestResults(p => { const n = { ...p }; delete n[ip]; return n; }), 6000);
  };

  const handleSaveReceivers = () => {
    startRxSave(async () => {
      const valid = receivers.filter(r => r.ip.trim());
      const r = await saveReceiversAction(valid);
      push(r.success ? 'Receivers saved & applied.' : (r.error ?? 'Save failed'), r.success);
    });
  };

  // ── Monitor split ────────────────────────────────────────────────────────────
  const [mon1Keys,     setMon1Keys]   = useState<string[]>(initial.monitor1RfKeys);
  const [mon2Keys,     setMon2Keys]   = useState<string[]>(initial.monitor2RfKeys);
  const [monSaving,    startMonSave]  = useTransition();

  const toggleMonitor = (rfKey: string) => {
    if (mon1Keys.includes(rfKey)) {
      setMon1Keys(p => p.filter(k => k !== rfKey));
      setMon2Keys(p => [...p, rfKey].sort((a, b) => ALL_RF_KEYS.indexOf(a) - ALL_RF_KEYS.indexOf(b)));
    } else {
      setMon2Keys(p => p.filter(k => k !== rfKey));
      setMon1Keys(p => [...p, rfKey].sort((a, b) => ALL_RF_KEYS.indexOf(a) - ALL_RF_KEYS.indexOf(b)));
    }
  };

  const handleSaveMonitor = () => {
    startMonSave(async () => {
      const r = await saveMonitorLayoutAction(mon1Keys, mon2Keys);
      push(r.success ? 'Monitor layout saved.' : (r.error ?? 'Save failed'), r.success);
    });
  };

  // ── Video relay ──────────────────────────────────────────────────────────────
  const videoSocketRef = useRef<{ emit: (ev: string) => void; disconnect: () => void } | null>(null);
  const [videoRunning, setVideoRunning] = useState(false);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io: ioClient } = await import('socket.io-client');
      const socket = ioClient({ path: '/api/socket' });
      videoSocketRef.current = socket;
      socket.on('video:status', (data: { running: boolean }) => setVideoRunning(data.running));
      cleanup = () => { socket.disconnect(); videoSocketRef.current = null; };
    })();
    return () => cleanup?.();
  }, []);

  const handleVideoStart = useCallback(() => { videoSocketRef.current?.emit('video:start'); }, []);
  const handleVideoStop  = useCallback(() => { videoSocketRef.current?.emit('video:stop');  }, []);

  // ── Heartbeat (polls every 8 s) ──────────────────────────────────────────────
  const [heartbeat, setHeartbeat] = useState<HeartbeatEntry[]>([]);

  useEffect(() => {
    const poll = async () => {
      try { setHeartbeat(await getHeartbeatAction()); } catch { /* ignore */ }
    };
    void poll();
    const id = setInterval(poll, 8_000);
    return () => clearInterval(id);
  }, []);

  // ── Render ───────────────────────────────────────────────────────────────────
  const btn = (label: string, onClick: () => void, disabled = false, variant: 'primary' | 'ghost' = 'primary') =>
    <button
      onClick={onClick}
      disabled={disabled}
      className={`text-sm font-medium px-4 py-2 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
        variant === 'primary'
          ? 'bg-zinc-700 text-white hover:bg-zinc-600 active:bg-zinc-500'
          : 'bg-transparent border border-zinc-700 text-zinc-300 hover:bg-zinc-800'
      }`}
    >
      {label}
    </button>;

  return (
    <div className="min-h-screen bg-zinc-950 text-white">

      {/* ── Header ── */}
      <header className="sticky top-0 z-20 bg-zinc-950/90 backdrop-blur border-b border-zinc-800 px-6 py-4 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-white font-bold text-lg tracking-tight">MICBOARD ADMIN</h1>
          <p className="text-zinc-500 text-xs mt-0.5">Configuration & System Status</p>
        </div>
        <Link
          href="/micboard"
          className="text-xs font-medium text-zinc-400 hover:text-white border border-zinc-700 px-3 py-1.5 rounded-lg transition-colors"
        >
          ← Live View
        </Link>
      </header>

      <main className="max-w-3xl mx-auto px-6 py-8 flex flex-col gap-6">

        {/* ── System Status ── */}
        <Section title="System Status">
          <div className="flex flex-wrap gap-6">
            <div>
              <p className="text-zinc-500 text-xs uppercase tracking-widest mb-1">Last PCO Sync</p>
              <p className="text-white text-sm font-mono">
                {lastSynced
                  ? new Date(lastSynced).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
                  : '—'}
              </p>
            </div>
            <div>
              <p className="text-zinc-500 text-xs uppercase tracking-widest mb-1">Hardware Bridge</p>
              {heartbeat.length === 0 ? (
                <span className="text-zinc-600 text-sm">No receivers configured</span>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {heartbeat.map(h => (
                    <div key={h.ip} className="flex items-center gap-2">
                      <span className={`w-2 h-2 rounded-full flex-shrink-0 ${h.isAlive ? 'bg-emerald-400 animate-pulse' : 'bg-zinc-600'}`} />
                      <span className="text-sm text-zinc-300 font-mono">{h.ip}</span>
                      <span className="text-xs text-zinc-600">{h.isAlive ? timeAgo(h.lastSeen) : 'no signal'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Section>

        {/* ── PCO Configuration ── */}
        <Section title="PCO Configuration">
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <label className="flex flex-col gap-1.5">
                <span className="text-zinc-500 text-xs uppercase tracking-widest">App ID</span>
                <input
                  type="text"
                  value={pcoAppId}
                  onChange={e => setPcoAppId(e.target.value)}
                  placeholder="Your PCO App ID"
                  className="bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500 font-mono"
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-zinc-500 text-xs uppercase tracking-widest">Secret</span>
                <input
                  type="password"
                  value={pcoSecret}
                  onChange={e => setPcoSecret(e.target.value)}
                  placeholder="Your PCO Secret"
                  className="bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500 font-mono"
                />
              </label>
            </div>
            <label className="flex flex-col gap-1.5 sm:w-1/2">
              <span className="text-zinc-500 text-xs uppercase tracking-widest">Service Type ID</span>
              <input
                type="text"
                value={serviceTypeId}
                onChange={e => setServiceTypeId(e.target.value)}
                placeholder="22562"
                className="bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500 font-mono"
              />
            </label>
            <div className="flex gap-3 pt-1">
              {btn(pcoSaving ? 'Saving…' : 'Save PCO Settings', handleSavePco, pcoSaving)}
              {btn(syncing ? 'Syncing…' : 'Manual Sync →', handleSync, syncing, 'ghost')}
            </div>
          </div>
        </Section>

        {/* ── Receivers ── */}
        <Section title="Receiver Configuration">
          <div className="flex flex-col gap-3">
            {receivers.length === 0 && (
              <p className="text-zinc-600 text-sm italic">No receivers added yet.</p>
            )}
            {receivers.map((rx, i) => {
              const testState = testResults[rx.ip];
              return (
                <div key={i} className="flex items-center gap-2 flex-wrap">
                  <input
                    type="text"
                    value={rx.ip}
                    onChange={e => updateReceiver(i, 'ip', e.target.value)}
                    placeholder="192.168.1.10"
                    className="bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500 font-mono w-40"
                  />
                  <input
                    type="text"
                    value={rx.label}
                    onChange={e => updateReceiver(i, 'label', e.target.value)}
                    placeholder="Rack 1 – Top"
                    className="bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500 flex-1 min-w-32"
                  />
                  <button
                    onClick={() => handleTestConnection(rx.ip)}
                    disabled={!rx.ip || testState === 'testing'}
                    className="text-xs font-medium px-3 py-2 rounded-lg border border-zinc-700 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                  >
                    {testState === 'testing' ? 'Testing…' : 'Test'}
                  </button>
                  {testState === 'online'  && <span className="text-xs text-emerald-400 font-medium">● Online</span>}
                  {testState === 'offline' && <span className="text-xs text-red-400 font-medium">✕ Offline</span>}
                  <button
                    onClick={() => removeReceiver(i)}
                    className="text-zinc-600 hover:text-red-400 transition-colors text-lg leading-none px-1"
                    aria-label="Remove"
                  >
                    ×
                  </button>
                </div>
              );
            })}
            <div className="flex gap-3 pt-2">
              {btn('+ Add Receiver', addReceiver, false, 'ghost')}
              {btn(rxSaving ? 'Saving…' : 'Save & Apply', handleSaveReceivers, rxSaving)}
            </div>
            <p className="text-zinc-600 text-xs mt-1">
              IPs are assigned RF channels in order: first IP → RF1/RF2, second → RF3/RF4, etc.
              Saving applies the new configuration immediately — no server restart needed.
            </p>
          </div>
        </Section>

        {/* ── Video Relay ── */}
        <Section title="Video Relay">
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${videoRunning ? 'bg-emerald-400 animate-pulse' : 'bg-zinc-600'}`} />
              <span className="text-sm text-zinc-300">
                {videoRunning ? 'Relay running — streaming to stage-plot pages' : 'Relay stopped'}
              </span>
            </div>
            <div className="flex gap-3">
              {videoRunning
                ? btn('Stop Relay', handleVideoStop, false, 'ghost')
                : btn('Start Relay', handleVideoStart)}
            </div>
            <p className="text-zinc-600 text-xs">
              Pulls RTSP from 192.168.8.217:554 and streams MPEG1 to /stage-plot-back and /stage-plot-front over WebSocket port 9999. FFmpeg must be installed and on PATH.
            </p>
          </div>
        </Section>

        {/* ── Monitor Assignment ── */}
        <Section title="Monitor Assignment">
          <p className="text-zinc-500 text-sm mb-4">
            Click an RF badge to toggle it between Left Screen and Right Screen.
          </p>
          <div className="grid grid-cols-2 gap-6">
            {[
              { label: 'Left Screen', keys: mon1Keys },
              { label: 'Right Screen', keys: mon2Keys },
            ].map(({ label, keys }) => (
              <div key={label}>
                <p className="text-zinc-500 text-xs uppercase tracking-widest mb-2">{label}</p>
                <div className="flex flex-wrap gap-1.5 min-h-10">
                  {keys.map(k => (
                    <button
                      key={k}
                      onClick={() => toggleMonitor(k)}
                      className="text-xs font-mono font-semibold px-2.5 py-1 rounded-md bg-zinc-800 border border-zinc-600 text-zinc-200 hover:border-zinc-400 transition-colors"
                    >
                      {k}
                    </button>
                  ))}
                  {keys.length === 0 && <span className="text-zinc-700 text-xs italic">Empty</span>}
                </div>
              </div>
            ))}
          </div>

          {/* Unassigned warning */}
          {(() => {
            const assigned = new Set([...mon1Keys, ...mon2Keys]);
            const unassigned = ALL_RF_KEYS.filter(k => !assigned.has(k));
            return unassigned.length > 0 ? (
              <p className="text-amber-500 text-xs mt-3">
                Unassigned (won't appear on either screen): {unassigned.join(', ')}
              </p>
            ) : null;
          })()}

          <div className="pt-4">
            {btn(monSaving ? 'Saving…' : 'Save Monitor Layout', handleSaveMonitor, monSaving)}
          </div>
        </Section>
      </main>

      {/* ── Toast stack ── */}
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
