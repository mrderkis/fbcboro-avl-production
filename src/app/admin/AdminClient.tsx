'use client';

import { useState, useEffect, useTransition, useCallback } from 'react';
import Link from 'next/link';
import { syncAction, refreshPeopleAction } from '@/app/actions/pco';
import { syncGoogleSheetAction } from '@/app/actions/googleSheet';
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

// ─── App navigation ──────────────────────────────────────────────────────────────
// Every page in the app, grouped, so the admin screen is the hub you can reach
// anything from. Update this list when routes are added.

const NAV_GROUPS: { heading: string; links: { href: string; label: string; desc: string }[] }[] = [
  {
    heading: 'Live Service',
    links: [
      { href: '/live',       label: 'Live Operator',  desc: 'Run the service — cues, drift, skip, end' },
      { href: '/live/show',  label: 'Live Show',      desc: 'Presenter screen — prev / current / next' },
    ],
  },
  {
    heading: 'Displays',
    links: [
      { href: '/monitor1',   label: 'Monitor 1',      desc: 'Left screen — receiver HUD' },
      { href: '/monitor2',   label: 'Monitor 2',      desc: 'Right screen — receiver HUD + plan' },
      { href: '/micboard',   label: 'Micboard',       desc: 'Live mic control board' },
      { href: '/mic-check',  label: 'Mic Check',      desc: 'Single-mic test utility' },
    ],
  },
  {
    heading: 'Stage Plot',
    links: [
      { href: '/stage-plot',        label: 'Stage Plot',       desc: 'Editor — drag positions, scenes' },
      { href: '/stage-plot-front',  label: 'Stage (Front)',    desc: 'Fullscreen kiosk — stage view' },
      { href: '/stage-plot-back',   label: 'Stage (Back)',     desc: 'Fullscreen kiosk — reversed' },
    ],
  },
  {
    heading: 'Matrix',
    links: [
      { href: '/matrix',             label: 'Matrix',         desc: 'Roster + order of service' },
      { href: '/matrix/production',  label: 'Production',     desc: 'Production booth display' },
      { href: '/matrix/worship',     label: 'Worship',        desc: 'Green room display' },
      { href: '/matrix/broadcast',   label: 'Broadcast',      desc: 'Broadcast control display' },
      { href: '/matrix/admin',       label: 'Matrix Admin',   desc: 'Configure matrix displays' },
    ],
  },
  {
    heading: 'Configuration',
    links: [
      { href: '/config',     label: 'Display Config', desc: 'Card sizes, image scale, live show text' },
    ],
  },
];

function NavGrid() {
  return (
    <div className="flex flex-col gap-5">
      {NAV_GROUPS.map(group => (
        <div key={group.heading}>
          <p className="text-zinc-500 text-xs uppercase tracking-widest mb-2">{group.heading}</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {group.links.map(l => (
              <Link
                key={l.href}
                href={l.href}
                className="group flex flex-col gap-0.5 rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2.5 hover:border-zinc-600 hover:bg-zinc-800/60 transition-colors"
              >
                <span className="text-white text-sm font-semibold group-hover:text-cyan-300 transition-colors">{l.label}</span>
                <span className="text-zinc-500 text-[11px] leading-tight">{l.desc}</span>
              </Link>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Display launcher ────────────────────────────────────────────────────────────
// Pops a display view open in its own chrome-light window (no tabs/bookmarks),
// sized to the screen. For a TRUE chromeless kiosk, install the app (PWA) or
// launch Chrome with --kiosk <url>; the copy button grabs the full URL.

const LAUNCH_VIEWS: { href: string; label: string }[] = [
  { href: '/mic-check/prod',        label: 'Mic Board (center)' },
  { href: '/mic-check/prod/top',    label: 'Mic Board (top)' },
  { href: '/mic-check/prod/bottom', label: 'Mic Board (bottom)' },
  { href: '/mic-check',             label: 'Mic Check (stage overlay)' },
  { href: '/live/show',             label: 'Live Show' },
  { href: '/monitor1',              label: 'Monitor 1' },
  { href: '/monitor2',              label: 'Monitor 2' },
  { href: '/stage-plot-front',      label: 'Stage (Front)' },
  { href: '/stage-plot-back',       label: 'Stage (Back)' },
];

function DisplayLauncher({ push }: { push: (msg: string, ok: boolean) => void }) {
  const openWindow = (href: string) => {
    const url = new URL(href, window.location.origin).toString();
    // Open as a separate popup window with minimal chrome. Many browsers ignore
    // most of these flags now (PWA install / --kiosk is the real chromeless
    // path), but popup=yes still drops tabs/bookmarks in a fresh window.
    window.open(
      url,
      `fbc-${href}`,
      'popup=yes,noopener,width=1920,height=1080,left=0,top=0',
    );
  };

  const copyKioskCmd = async (href: string) => {
    const url = new URL(href, window.location.origin).toString();
    try {
      await navigator.clipboard.writeText(url);
      push('Display URL copied.', true);
    } catch {
      push(url, true);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      {LAUNCH_VIEWS.map(v => (
        <div key={v.href} className="flex items-center gap-2">
          <button
            onClick={() => openWindow(v.href)}
            className="flex-1 text-left text-sm font-medium text-white rounded-lg border border-zinc-700 bg-zinc-900/60 px-3 py-2 hover:border-cyan-600 hover:bg-zinc-800/60 transition-colors"
          >
            {v.label}
            <span className="text-zinc-600 text-xs font-mono ml-2">{v.href}</span>
          </button>
          <button
            onClick={() => copyKioskCmd(v.href)}
            title="Copy the full URL (for Chrome --kiosk or PWA install)"
            className="text-xs font-medium px-2.5 py-2 rounded-lg border border-zinc-700 text-zinc-400 hover:bg-zinc-800 transition-colors whitespace-nowrap"
          >
            Copy URL
          </button>
        </div>
      ))}
      <p className="text-zinc-600 text-xs mt-1 leading-relaxed">
        <strong className="text-zinc-400">Open</strong> pops the view in a separate window.
        For a fully chrome-free display: open the view, then Chrome ⋮ →{' '}
        <span className="text-zinc-400">&ldquo;Cast, save, and share&rdquo; → &ldquo;Install page as app&rdquo;</span>{' '}
        (launches with no address bar), or run{' '}
        <code className="text-cyan-400">chrome --kiosk &lt;url&gt;</code> with the copied URL.
      </p>
    </div>
  );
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
  const [sheetSyncing,   startSheetSync]    = useTransition();
  const [peopleRefreshing, startPeopleRefresh] = useTransition();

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

  // People (names, nicknames, avatars) come from people.json, which webhooks
  // are supposed to keep current. When they aren't arriving this is the only way
  // to pick up a nickname someone changed in PCO.
  const handleRefreshPeople = useCallback(() => {
    startPeopleRefresh(async () => {
      const r = await refreshPeopleAction();
      push(
        r.success ? `People cache refreshed — ${r.count ?? 0} people.` : (r.error ?? 'Refresh failed'),
        r.success,
      );
    });
  }, [push]);

  const handleSyncSheet = useCallback(() => {
    startSheetSync(async () => {
      const r = await syncGoogleSheetAction();
      push(
        r.success ? (r.message ?? 'Sheet synced.') : (r.error ?? 'Sheet sync failed'),
        r.success,
      );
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

        {/* ── Navigation ── */}
        <Section title="Pages">
          <NavGrid />
        </Section>

        {/* ── Launch Display (chromeless windows) ── */}
        <Section title="Launch Display">
          <DisplayLauncher push={push} />
        </Section>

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
            <div className="flex flex-wrap gap-3 pt-1">
              {btn(pcoSaving ? 'Saving…' : 'Save PCO Settings', handleSavePco, pcoSaving)}
              {btn(syncing ? 'Syncing…' : 'Manual Sync →', handleSync, syncing, 'ghost')}
              {btn(sheetSyncing ? 'Syncing Sheet…' : 'Sync Google Sheet →', handleSyncSheet, sheetSyncing, 'ghost')}
              {btn(peopleRefreshing ? 'Refreshing People…' : 'Refresh People Cache →', handleRefreshPeople, peopleRefreshing, 'ghost')}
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
                Unassigned (won&apos;t appear on either screen): {unassigned.join(', ')}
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
