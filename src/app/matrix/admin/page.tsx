'use client';

import { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import {
  getDisplaySettings,
  saveDisplaySettings,
} from '@/app/actions/matrix-displays';
import {
  CORE_DISPLAY_KEYS,
  isCoreDisplayKey,
  isReservedSlug,
  displayKeyFromSlug,
  slugify,
  MIN_SERVICE_COUNT,
  MAX_SERVICE_COUNT,
  SIZING_LIMITS,
  DEFAULT_SIZING,
  type DisplaySizing,
  type DisplaySettings,
  type DisplayConfig,
} from '@/config/matrixDisplays';

type SaveState = { kind: 'idle' | 'saving' | 'saved' } | { kind: 'error'; message: string };

export default function MatrixAdminPage() {
  const [config, setConfig] = useState<DisplayConfig>({});
  /** Slugs that exist on disk — anything else has no route to preview yet. */
  const [savedSlugs, setSavedSlugs] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [isDirty, setIsDirty] = useState(false);
  const [newName, setNewName] = useState('');
  const [newSlug, setNewSlug] = useState('');

  const adopt = useCallback((data: DisplayConfig) => {
    setConfig(data);
    setSavedSlugs(Object.values(data).map((d) => d.slug));
  }, []);

  useEffect(() => {
    getDisplaySettings().then((data) => {
      adopt(data);
      setIsLoading(false);
    });
  }, [adopt]);

  // Another Command Center window saved — pull in its changes, but never stomp
  // on edits being typed here.
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('matrix:displays-update', (cfg: DisplayConfig) => {
        setSavedSlugs(Object.values(cfg).map((d) => d.slug));
        setConfig((prev) => (isDirty ? prev : cfg));
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, [isDirty]);

  /** Every mutation funnels through here so the dirty flag can't drift. */
  const edit = (next: DisplayConfig) => {
    setConfig(next);
    setIsDirty(true);
    setSave({ kind: 'idle' });
  };

  /**
   * Catch anything the server would silently drop on normalize, so the operator
   * gets told instead of watching a destination quietly vanish.
   */
  const validationError = (): string | null => {
    const seen = new Set<string>();
    for (const [key, display] of Object.entries(config)) {
      if (!display.name.trim()) return `"${key}" needs a name.`;
      if (!display.slug) return `"${display.name}" needs a URL path.`;
      if (!isCoreDisplayKey(key) && isReservedSlug(display.slug))
        return `"/matrix/${display.slug}" is a built-in page — pick another URL path for "${display.name}".`;
      if (seen.has(display.slug))
        return `Two destinations share the URL path "${display.slug}".`;
      seen.add(display.slug);
    }
    return null;
  };

  const handleSave = async () => {
    const invalid = validationError();
    if (invalid) {
      setSave({ kind: 'error', message: invalid });
      return;
    }

    setSave({ kind: 'saving' });
    const result = await saveDisplaySettings(config);

    if (!result.success || !result.config) {
      setSave({ kind: 'error', message: result.error ?? 'Save failed' });
      return;
    }

    // Snap to what actually landed on disk (slugs cleaned, core displays restored).
    adopt(result.config);
    setIsDirty(false);
    setSave({ kind: 'saved' });
    setTimeout(() => setSave((s) => (s.kind === 'saved' ? { kind: 'idle' } : s)), 1500);
  };

  const handleAddNew = () => {
    const name = newName.trim();
    const safeSlug = slugify(newSlug);

    if (!name || !safeSlug) {
      setSave({ kind: 'error', message: 'Enter a name and a URL path.' });
      return;
    }
    if (isReservedSlug(safeSlug)) {
      setSave({
        kind: 'error',
        message: `"/matrix/${safeSlug}" is a built-in page — pick another URL path.`,
      });
      return;
    }
    if (Object.values(config).some((d) => d.slug === safeSlug)) {
      setSave({ kind: 'error', message: `The URL path "${safeSlug}" is already in use.` });
      return;
    }

    const objectKey = displayKeyFromSlug(safeSlug);
    if (config[objectKey]) {
      setSave({ kind: 'error', message: `The key "${objectKey}" is already in use.` });
      return;
    }

    const newDisplay: DisplaySettings = {
      name,
      slug: safeSlug,
      serviceCount: 4,
      showSpecials: true,
      hideParkedSections: false,
      splitSpecials: false,
      teams: { vocalists: true, rhythm: true, tech: true, safety: true, orchestra: false, additionalSeating: false },
      sizing: { ...DEFAULT_SIZING },
    };
    edit({ ...config, [objectKey]: newDisplay });
    setNewName('');
    setNewSlug('');
  };

  const removeDisplay = (key: string) => {
    if (isCoreDisplayKey(key)) return; // built-in route — guarded in the UI too
    if (!confirm(`Delete "${config[key]?.name ?? key}"? /matrix/${config[key]?.slug} will stop working.`))
      return;
    const updated = { ...config };
    delete updated[key];
    edit(updated);
  };

  const updateDisplay = (key: string, updates: Partial<DisplaySettings>) => {
    edit({ ...config, [key]: { ...config[key], ...updates } });
  };

  const updateTeam = (
    key: string,
    teamKey: keyof DisplaySettings['teams'],
    value: boolean
  ) => {
    edit({
      ...config,
      [key]: { ...config[key], teams: { ...config[key].teams, [teamKey]: value } },
    });
  };

  const updateSizing = (key: string, k: keyof DisplaySizing, value: number) => {
    const current = config[key].sizing ?? DEFAULT_SIZING;
    edit({ ...config, [key]: { ...config[key], sizing: { ...current, [k]: value } } });
  };

  if (isLoading)
    return (
      <div className="flex-1 bg-[#090C0F] text-white flex items-center justify-center font-black uppercase tracking-widest">
        Loading Command Center...
      </div>
    );

  const saveLabel =
    save.kind === 'saving' ? 'Saving...'
    : save.kind === 'saved' ? 'Saved!'
    : isDirty ? 'Save All Changes *'
    : 'Save All Changes';

  return (
    <div className="flex-1 min-h-0 bg-[#090C0F] text-white p-8 overflow-y-auto font-poppins">
      <style>{`
        .font-larken { font-family: var(--font-larken), serif; }
        .font-poppins { font-family: var(--font-poppins), sans-serif; }
      `}</style>

      <div className="max-w-4xl mx-auto">
        <div className="flex items-center justify-between mb-8 border-b border-white/10 pb-4">
          <div>
            <h1 className="text-3xl font-black uppercase text-[#35E1E5] font-larken tracking-widest">
              Command Center
            </h1>
            <p className="text-slate-400 text-sm font-bold uppercase tracking-widest mt-1">
              Manage Matrix Display Destinations
            </p>
          </div>
          <button
            onClick={handleSave}
            disabled={save.kind === 'saving'}
            className={`px-8 py-3 rounded font-black uppercase text-sm transition-all shadow-lg ${
              save.kind === 'saved'
                ? 'bg-green-500 text-black'
                : 'bg-[#E5B429] hover:bg-yellow-300 text-black'
            }`}
          >
            {saveLabel}
          </button>
        </div>

        {save.kind === 'error' && (
          <div className="bg-red-950/60 border-2 border-red-500/60 rounded p-4 mb-8 text-red-200 font-bold">
            {save.message}
          </div>
        )}

        {/* Create new */}
        <div className="bg-[#225262]/20 border-2 border-[#35E1E5]/30 rounded p-6 mb-12 shadow-lg">
          <h2 className="text-lg font-black uppercase text-[#35E1E5] mb-4 tracking-widest">
            Create New Destination
          </h2>
          <div className="flex gap-4 items-end">
            <div className="flex-1">
              <label className="text-[10px] font-black uppercase text-slate-400 mb-1 block tracking-widest">
                Destination Name
              </label>
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className="w-full bg-black/50 border border-white/20 rounded px-3 py-2 text-white font-bold outline-none focus:border-[#35E1E5] transition-colors"
                placeholder="e.g., Lobby TV"
              />
            </div>
            <div className="flex-1">
              <label className="text-[10px] font-black uppercase text-slate-400 mb-1 block tracking-widest">
                URL Path
              </label>
              <div className="flex items-center">
                <span className="bg-black/80 border border-r-0 border-white/20 rounded-l px-3 py-2 text-slate-500 font-bold">
                  /matrix/
                </span>
                <input
                  type="text"
                  value={newSlug}
                  onChange={(e) => setNewSlug(slugify(e.target.value))}
                  onKeyDown={(e) => e.key === 'Enter' && handleAddNew()}
                  className="w-full bg-black/50 border border-white/20 rounded-r px-3 py-2 text-white font-bold outline-none focus:border-[#35E1E5] transition-colors"
                  placeholder="lobby"
                />
              </div>
            </div>
            <button
              onClick={handleAddNew}
              className="px-6 py-2 bg-[#35E1E5] hover:bg-white text-black font-black uppercase text-[13px] rounded h-[42px] transition-colors"
            >
              Add to List
            </button>
          </div>
          <p className="text-[11px] font-bold text-slate-500 mt-3 uppercase tracking-wider">
            New destinations go live at /matrix/&lt;path&gt; once you save.
          </p>
        </div>

        {/* Existing destinations */}
        <div className="space-y-4">
          <h2 className="text-lg font-black uppercase text-slate-400 mb-2 tracking-widest border-b border-white/10 pb-2">
            Existing Destinations
          </h2>

          {Object.keys(config).length === 0 && (
            <div className="text-center p-12 border-2 border-dashed border-white/20 rounded text-slate-500 font-black uppercase">
              No destinations configured.
            </div>
          )}

          {Object.entries(config).map(([key, display]) => {
            const isCore = isCoreDisplayKey(key);
            const isLive = savedSlugs.includes(display.slug);

            return (
              <div
                key={key}
                className="bg-[#10313A] border border-[#225262] rounded p-4 flex flex-col gap-4 shadow-lg relative overflow-hidden"
              >
                <div className="absolute top-0 right-0 bg-black/40 px-3 py-1 rounded-bl text-[10px] font-black text-slate-500 tracking-widest">
                  {isCore && <span className="text-[#35E1E5] mr-2">BUILT-IN</span>}
                  JSON KEY: {key}
                </div>

                <div className="flex gap-4 items-end mt-2">
                  <div className="flex-1">
                    <label className="text-[10px] font-black uppercase text-[#35E1E5] mb-1 block tracking-widest">
                      Destination Name
                    </label>
                    <input
                      type="text"
                      value={display.name}
                      onChange={(e) => updateDisplay(key, { name: e.target.value })}
                      className="w-full bg-black/50 border border-white/20 rounded px-3 py-2 text-white font-bold outline-none focus:border-[#35E1E5] transition-colors"
                    />
                  </div>

                  <div className="flex-1">
                    <label className="text-[10px] font-black uppercase text-[#E5B429] mb-1 block tracking-widest">
                      URL Path
                    </label>
                    <div className="flex items-center">
                      <span className="bg-black/80 border border-r-0 border-white/20 rounded-l px-3 py-2 text-slate-500 font-bold">
                        /matrix/
                      </span>
                      <input
                        type="text"
                        value={display.slug}
                        readOnly={isCore}
                        title={isCore ? 'Built-in display — this URL is fixed.' : undefined}
                        onChange={(e) => updateDisplay(key, { slug: slugify(e.target.value) })}
                        className={`w-full border border-white/20 rounded-r px-3 py-2 font-bold outline-none transition-colors ${
                          isCore
                            ? 'bg-black/70 text-slate-400 cursor-not-allowed'
                            : 'bg-black/50 text-white focus:border-[#E5B429]'
                        }`}
                      />
                    </div>
                  </div>

                  <div className="w-36">
                    <label className="text-[10px] font-black uppercase text-[#35E1E5] mb-1 block tracking-widest">
                      Services
                    </label>
                    <select
                      value={display.serviceCount}
                      onChange={(e) =>
                        updateDisplay(key, { serviceCount: Number(e.target.value) })
                      }
                      className="w-full bg-black/50 border border-white/20 rounded px-3 py-2 text-white font-bold outline-none focus:border-[#35E1E5]"
                    >
                      {Array.from(
                        { length: MAX_SERVICE_COUNT - MIN_SERVICE_COUNT + 1 },
                        (_, i) => i + MIN_SERVICE_COUNT
                      ).map((n) => (
                        <option key={n} value={n}>
                          {n} Services
                        </option>
                      ))}
                    </select>
                  </div>

                  {isLive ? (
                    <Link
                      href={`/matrix/${display.slug}`}
                      target="_blank"
                      className="px-4 py-2 bg-blue-900/40 hover:bg-blue-600 border border-blue-500/50 rounded text-white font-black uppercase text-[12px] h-[42px] transition-colors flex items-center justify-center"
                    >
                      Preview
                    </Link>
                  ) : (
                    <span
                      title="Save first — this URL does not exist yet."
                      className="px-4 py-2 bg-black/30 border border-white/10 rounded text-slate-600 font-black uppercase text-[12px] h-[42px] flex items-center justify-center cursor-not-allowed"
                    >
                      Preview
                    </span>
                  )}

                  {isCore ? (
                    <span
                      title="Built-in display — cannot be deleted."
                      className="px-4 py-2 bg-black/30 border border-white/10 rounded text-slate-600 font-black uppercase text-[12px] h-[42px] flex items-center justify-center cursor-not-allowed"
                    >
                      Delete
                    </span>
                  ) : (
                    <button
                      onClick={() => removeDisplay(key)}
                      className="px-4 py-2 bg-red-900/40 hover:bg-red-600 border border-red-500/50 rounded text-white font-black uppercase text-[12px] h-[42px] transition-colors"
                    >
                      Delete
                    </button>
                  )}
                </div>

                <div className="bg-black/30 rounded p-3 border border-white/5 flex flex-wrap gap-x-6 gap-y-3">
                  <div className="w-full text-[10px] font-black uppercase text-slate-500 tracking-widest border-b border-white/10 pb-1 mb-1">
                    Visible Components
                  </div>

                  {(
                    Object.keys(display.teams) as Array<keyof DisplaySettings['teams']>
                  ).map((team) => (
                    <label key={team} className="flex items-center gap-2 cursor-pointer group">
                      <input
                        type="checkbox"
                        checked={display.teams[team]}
                        onChange={(e) => updateTeam(key, team, e.target.checked)}
                        className="w-4 h-4 accent-[#E5B429] cursor-pointer"
                      />
                      <span
                        className={`font-bold uppercase text-sm transition-colors ${
                          display.teams[team]
                            ? 'text-white'
                            : 'text-slate-500 group-hover:text-slate-300'
                        }`}
                      >
                        {team}
                      </span>
                    </label>
                  ))}

                  <div className="w-[1px] h-6 bg-white/20 mx-2 hidden sm:block" />

                  <label className="flex items-center gap-2 cursor-pointer group">
                    <input
                      type="checkbox"
                      checked={display.showSpecials}
                      onChange={(e) => updateDisplay(key, { showSpecials: e.target.checked })}
                      className="w-4 h-4 accent-[#35E1E5] cursor-pointer"
                    />
                    <span
                      className={`font-bold uppercase text-sm transition-colors ${
                        display.showSpecials
                          ? 'text-[#35E1E5]'
                          : 'text-slate-500 group-hover:text-slate-300'
                      }`}
                    >
                      Choir / Specials
                    </span>
                  </label>

                  {/* Only meaningful while the specials column is on. */}
                  {display.showSpecials && (
                    <label
                      className="flex items-center gap-2 cursor-pointer group"
                      title="Hides FUTURE WEEKS, FOR CONSIDERATION and CHRISTMAS — and the songs under them — so the specials column only shows what is for this week."
                    >
                      <input
                        type="checkbox"
                        checked={display.hideParkedSections}
                        onChange={(e) =>
                          updateDisplay(key, { hideParkedSections: e.target.checked })
                        }
                        className="w-4 h-4 accent-[#35E1E5] cursor-pointer"
                      />
                      <span
                        className={`font-bold uppercase text-sm transition-colors ${
                          display.hideParkedSections
                            ? 'text-[#35E1E5]'
                            : 'text-slate-500 group-hover:text-slate-300'
                        }`}
                      >
                        This Week Only
                      </span>
                    </label>
                  )}

                  {display.showSpecials && (
                    <label
                      className="flex items-center gap-2 cursor-pointer group"
                      title="Choir Rehearsal gets a column of its own and the other choirs share a second. The weeks each narrow slightly to make room — none is dropped."
                    >
                      <input
                        type="checkbox"
                        checked={display.splitSpecials}
                        onChange={(e) =>
                          updateDisplay(key, { splitSpecials: e.target.checked })
                        }
                        className="w-4 h-4 accent-[#35E1E5] cursor-pointer"
                      />
                      <span
                        className={`font-bold uppercase text-sm transition-colors ${
                          display.splitSpecials
                            ? 'text-[#35E1E5]'
                            : 'text-slate-500 group-hover:text-slate-300'
                        }`}
                      >
                        Two Specials Columns
                      </span>
                    </label>
                  )}
                </div>

                {/* Per-URL sizing — lets the same layout fit a big TV or a small monitor. */}
                <div className="bg-black/30 rounded p-3 border border-white/5">
                  <div className="flex items-center justify-between text-[10px] font-black uppercase text-slate-500 tracking-widest border-b border-white/10 pb-1 mb-3">
                    <span>Screen Size</span>
                    <button
                      onClick={() => updateDisplay(key, { sizing: { ...DEFAULT_SIZING } })}
                      className="text-slate-500 hover:text-[#35E1E5] uppercase tracking-widest"
                    >
                      Reset
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-3">
                    {(Object.keys(SIZING_LIMITS) as (keyof DisplaySizing)[]).map((k) => {
                      const lim = SIZING_LIMITS[k];
                      const value = (display.sizing ?? DEFAULT_SIZING)[k];
                      return (
                        <label key={k} className="flex flex-col gap-1">
                          <span className="flex justify-between text-[11px] font-black uppercase tracking-widest">
                            <span className={value === lim.def ? 'text-slate-400' : 'text-[#E5B429]'}>{lim.label}</span>
                            <span className="text-white tabular-nums">{value}{lim.unit}</span>
                          </span>
                          <input
                            type="range"
                            min={lim.min}
                            max={lim.max}
                            step={lim.step}
                            value={value}
                            onChange={(e) => updateSizing(key, k, Number(e.target.value))}
                            className="w-full accent-[#E5B429] cursor-pointer"
                          />
                        </label>
                      );
                    })}
                  </div>
                  <p className="text-[10px] font-bold text-slate-600 mt-3 uppercase tracking-wider">
                    Overall Scale shrinks everything together · Text Size changes text only ·
                    Specials Width is relative to one service column (lower = wider services).
                  </p>
                </div>
              </div>
            );
          })}
        </div>

        <p className="text-[11px] font-bold text-slate-600 mt-8 uppercase tracking-wider text-center">
          Saving pushes changes to every open display instantly. Built-in displays
          ({CORE_DISPLAY_KEYS.join(', ')}) keep their URLs and cannot be removed.
        </p>
      </div>
    </div>
  );
}
