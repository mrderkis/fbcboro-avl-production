'use client';

import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useLayoutEffect,
} from 'react';
import type { StagePositions, PuckPosition } from '@/lib/stage-positions';
import { saveScene, migrateDefaultScene, saveVocalTemplate } from '@/app/actions/stage';

// ─── SSC socket payload ───────────────────────────────────────────────────────

interface SscUpdate {
  receiverIp: string;
  channel: 1 | 2;
  mute: boolean | null;
  battery: number | null;
  signal: number | null;
  txName: string | null;
  txConnected: boolean;
  af?: number | null;
  batteryLifetime?: number | null;
}

interface SceneChangePayload {
  sceneId: string;
  defaultPositions: Record<string, PuckPosition>;
  scenePositions:   Record<string, PuckPosition>;
}

// ─── Stage constants ───────────────────────────────────────────────────────────

const STAGE_W = 1920;
const STAGE_H = 1080;

// Card dimensions (rounded-rect puck)
const BOX    = 120; // width & horizontal drag unit
const PUCK_H =  88; // card height

const GRID = 20;

const STAGING_X    =  40;
const STAGING_Y    =  24;
const STAGING_COLS =  12;
const STAGING_GAP  = BOX    + 16; // horizontal spacing between cards
const STAGING_VGAP = PUCK_H + 14; // vertical spacing between card rows

const LEGACY_POSITIONS_KEY = 'stage-plot-positions-v2';

// ─── Vocalist layout templates ─────────────────────────────────────────────────
// Each "X Front" template has three rows: FRONTLINE → BGV_MIDDLE → BGV_BACK.
// Vocalists are sorted by RF number and filled row-by-row, overflowing onto
// the next row. The trailing _N suffix lets each frontline size have its own
// middle/back layout (since balance shifts when fewer pucks are up front).
// Coordinates are top-left of each puck in stage space (1920×1080), grid-snapped.

// 5 Front
const FRONTLINE_5  = [{ x: 460, y: 540 }, { x: 680, y: 540 }, { x: 900, y: 540 }, { x: 1120, y: 540 }, { x: 1340, y: 540 }];
const BGV_MIDDLE_5 = [{ x: 400, y: 360 }, { x: 700, y: 360 }, { x: 1000, y: 360 }, { x: 1300, y: 360 }];
const BGV_BACK_5   = [{ x: 400, y: 180 }, { x: 700, y: 180 }, { x: 1000, y: 180 }, { x: 1300, y: 180 }];

// 4 Front
const FRONTLINE_4  = [{ x: 1380, y: 540 }, { x: 1080, y: 540 }, { x: 1020, y: 540 }, { x: 1240, y: 540 }];
const BGV_MIDDLE_4 = [{ x: 400, y: 360 }, { x: 700, y: 360 }, { x: 1000, y: 360 }, { x: 1300, y: 360 }];
const BGV_BACK_4   = [{ x: 400, y: 180 }, { x: 700, y: 180 }, { x: 1000, y: 180 }, { x: 1300, y: 180 }];

// 3 Front
const FRONTLINE_3  = [{ x: 680, y: 540 }, { x: 900, y: 540 }, { x: 1120, y: 540 }];
const BGV_MIDDLE_3 = [{ x: 400, y: 360 }, { x: 700, y: 360 }, { x: 1000, y: 360 }, { x: 1300, y: 360 }];
const BGV_BACK_3   = [{ x: 400, y: 180 }, { x: 700, y: 180 }, { x: 1000, y: 180 }, { x: 1300, y: 180 }];

// Split L/R — vocalists stack down each side, alternating L→R by RF order.
const SPLIT_LEFT  = [{ x: 200, y: 220 }, { x: 200, y: 360 }, { x: 200, y: 500 }, { x: 200, y: 640 }, { x: 200, y: 780 }, { x: 200, y: 920 }];
const SPLIT_RIGHT = [{ x: 1620, y: 220 }, { x: 1620, y: 360 }, { x: 1620, y: 500 }, { x: 1620, y: 640 }, { x: 1620, y: 780 }, { x: 1620, y: 920 }];

interface VocalTemplate {
  id:        string;
  label:     string;
  saveLabel: string;
}

function rfNumber(m: StageMember): number {
  const n = parseInt((m.micAssignment ?? '').replace(/[^\d]/g, ''), 10);
  return Number.isFinite(n) ? n : 999;
}

/**
 * Built-in fallback slot list per template id, used until the user saves their
 * own. Returns a flat array — vocalists sorted by RF order get placed at slot[i].
 */
function getDefaultSlots(templateId: string): Pos[] {
  switch (templateId) {
    case '5front': return [...FRONTLINE_5, ...BGV_MIDDLE_5, ...BGV_BACK_5];
    case '4front': return [...FRONTLINE_4, ...BGV_MIDDLE_4, ...BGV_BACK_4];
    case '3front': return [...FRONTLINE_3, ...BGV_MIDDLE_3, ...BGV_BACK_3];
    case 'split': {
      const out: Pos[] = [];
      const max = Math.max(SPLIT_LEFT.length, SPLIT_RIGHT.length);
      for (let i = 0; i < max; i++) {
        if (SPLIT_LEFT[i])  out.push(SPLIT_LEFT[i]!);
        if (SPLIT_RIGHT[i]) out.push(SPLIT_RIGHT[i]!);
      }
      return out;
    }
    default: return [];
  }
}

const VOCAL_TEMPLATES: VocalTemplate[] = [
  { id: '5front', label: '5 Front',   saveLabel: 'Save 5'     },
  { id: '4front', label: '4 Front',   saveLabel: 'Save 4'     },
  { id: '3front', label: '3 Front',   saveLabel: 'Save 3'     },
  { id: 'split',  label: 'Split L/R', saveLabel: 'Save Split' },
];

// ─── Types ────────────────────────────────────────────────────────────────────

type Pos       = { x: number; y: number };
type Positions = Record<string, Pos>;

export interface StageMember {
  id: string;
  name: string;
  position: string;
  team: 'Vocalists' | 'Band';
  micAssignment: string | null;
}

interface Props {
  members: StageMember[];
  stageImage: string;
  planTitle: string;
  planDate: string;
  ipChannelToRf: Record<string, string>;
  initialStagePositions: StagePositions;
  fullscreen?: boolean;
  initialReversed?: boolean;
  photoMap?: Record<string, string>;
  backgroundIsStream?: boolean;
  backgroundRotateDeg?: number;
}

// ─── Pure helpers ──────────────────────────────────────────────────────────────

function getPosKey(m: StageMember): string { return m.position; }

function getTeamRgb(position: string, team: 'Vocalists' | 'Band'): string {
  if (team === 'Band') {
    const p = position.trim().toLowerCase();
    if (p.includes('eg') || p.includes('electric') || p.includes('acoustic'))
      return '252, 140, 140';
    if (p.includes('bass') || p.includes('drum'))
      return '190, 110, 255';
    if (p.includes('piano') || p.includes('keys'))
      return '100, 240, 130';
  }
  return '255, 210, 60';
}


function formatDate(iso: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric',
    });
  } catch { return iso; }
}

function snapToGrid(v: number): number {
  return Math.round(v / GRID) * GRID;
}

function lookupPhoto(photoMap: Record<string, string>, ...candidates: (string | null | undefined)[]): string | null {
  function tryKey(k: string): string | null {
    return photoMap[k] ?? photoMap[k.toLowerCase()] ?? photoMap[k.toLowerCase().replace(/_/g, ' ')] ?? null;
  }
  for (const c of candidates) {
    if (!c) continue;
    const direct = tryKey(c);
    if (direct) return direct;
    // For full names like "Bill Crawford", also try "Bill_C" then "Bill"
    if (c.includes(' ')) {
      const parts = c.trim().split(/\s+/);
      const derived = `${parts[0]}_${parts.at(-1)![0]!.toUpperCase()}`;
      const r = tryKey(derived) ?? tryKey(parts[0]!);
      if (r) return r;
    }
  }
  return null;
}

function batteryColor(pct: number | null): string {
  if (pct === null) return 'rgba(255,255,255,0.12)';
  if (pct >= 60) return '#10B981';
  if (pct >= 40) return '#F59E0B';
  if (pct >= 20) return '#F97316';
  return '#EF4444';
}

function formatPositionLabel(position: string, team: 'Vocalists' | 'Band'): string {
  if (team === 'Vocalists') {
    const m = position.match(/^(RF\d+)/i);
    if (m) return m[1];
  }
  return position.slice(0, 16);
}

function mergeWithStaging(members: StageMember[], existing: Positions): Positions {
  const result = { ...existing };
  let idx = 0;
  for (const m of members) {
    const key = getPosKey(m);
    if (!result[key]) {
      const col = idx % STAGING_COLS;
      const row = Math.floor(idx / STAGING_COLS);
      result[key] = {
        x: STAGING_X + col * STAGING_GAP,
        y: STAGING_Y + row * STAGING_VGAP,
      };
      idx++;
    }
  }
  return result;
}

function resolveScenePositions(data: StagePositions, sceneId: string): Positions {
  const def    = data.scenes['default']?.puckPositions ?? {};
  const active = data.scenes[sceneId]?.puckPositions   ?? {};
  return { ...def, ...active };
}

// ─── Component ────────────────────────────────────────────────────────────────

export function StagePlotCanvas({
  members,
  stageImage,
  planTitle,
  planDate,
  ipChannelToRf,
  initialStagePositions,
  fullscreen = false,
  initialReversed = true,
  photoMap = {},
  backgroundIsStream = false,
  backgroundRotateDeg = 0,
}: Props) {
  const outerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const [scale,           setScale]           = useState(1);
  const [reversed,        setReversed]        = useState(initialReversed);
  const [positions,       setPositions]       = useState<Positions>({});
  const [selected,        setSelected]        = useState<string | null>(null);
  const [hoveredKey,      setHoveredKey]      = useState<string | null>(null);
  const [activeSceneId,   setActiveSceneId]   = useState(initialStagePositions.activeSceneId);
  const [sceneTransition, setSceneTransition] = useState(false);
  const [vocalTemplates,  setVocalTemplates]  = useState<Record<string, Pos[]>>(
    initialStagePositions.vocalTemplates ?? {}
  );
  const [savedFlash,      setSavedFlash]      = useState<string | null>(null);

  const activeSceneIdRef = useRef(activeSceneId);
  const membersRef       = useRef(members);
  const positionsRef     = useRef<Positions>({});
  useEffect(() => { activeSceneIdRef.current = activeSceneId; }, [activeSceneId]);
  useEffect(() => { membersRef.current = members; }, [members]);
  useEffect(() => { positionsRef.current = positions; }, [positions]);

  // Live SSC state keyed by RF number
  const [muteByRf,     setMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [batteryByRf,  setBatteryByRf]  = useState<Record<string, number | null>>({});
  const [signalByRf,   setSignalByRf]   = useState<Record<string, number | null>>({});
  const [hwByRf,       setHwByRf]       = useState<Record<string, string | null>>({});
  const [afByRf,       setAfByRf]       = useState<Record<string, number>>({});
  const [lifetimeByRf, setLifetimeByRf] = useState<Record<string, number | null>>({});
  const [txConnByRf,   setTxConnByRf]   = useState<Record<string, boolean>>({});

  const ipChannelToRfRef = useRef(ipChannelToRf);
  useEffect(() => { ipChannelToRfRef.current = ipChannelToRf; }, [ipChannelToRf]);

  const socketRef      = useRef<{ emit: (ev: string, d: unknown) => void } | null>(null);
  const lastEmitMsRef  = useRef<number>(0);

  // ── Socket.io ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socketRef.current = socket;

      socket.on('ssc:update', (u: SscUpdate) => {
        const rfKey = ipChannelToRfRef.current[`${u.receiverIp}:${u.channel}`];
        if (!rfKey) return;
        setMuteByRf(prev    => ({ ...prev, [rfKey]: u.mute    }));
        setBatteryByRf(prev => ({ ...prev, [rfKey]: u.battery }));
        setSignalByRf(prev  => ({ ...prev, [rfKey]: u.signal  }));
        setHwByRf(prev      => ({ ...prev, [rfKey]: u.txName  }));
        setTxConnByRf(prev  => ({ ...prev, [rfKey]: u.txConnected }));
        if (u.af != null)              setAfByRf(prev       => ({ ...prev, [rfKey]: u.af! }));
        if (u.batteryLifetime != null) setLifetimeByRf(prev => ({ ...prev, [rfKey]: u.batteryLifetime! }));
      });

      socket.on('stage:scene-change', (payload: SceneChangePayload) => {
        const merged = { ...payload.defaultPositions, ...payload.scenePositions };
        setActiveSceneId(payload.sceneId);
        activeSceneIdRef.current = payload.sceneId;
        setSceneTransition(true);
        setPositions(prev => mergeWithStaging(membersRef.current, { ...prev, ...merged }));
        setTimeout(() => setSceneTransition(false), 500);
      });

      // Live drag updates from other clients (server uses broadcast so we never get our own)
      socket.on('stage:puck-move', (data: { posKey: string; x: number; y: number }) => {
        setPositions(prev => ({ ...prev, [data.posKey]: { x: data.x, y: data.y } }));
      });

      // Bulk position updates from template applies on another client — animate.
      socket.on('stage:bulk-move', (data: { positions: Record<string, Pos> }) => {
        setSceneTransition(true);
        setPositions(prev => ({ ...prev, ...data.positions }));
        setTimeout(() => setSceneTransition(false), 500);
      });

      cleanup = () => { socketRef.current = null; socket.disconnect(); };
    })();
    return () => cleanup?.();
  }, []);

  // ── Scale ────────────────────────────────────────────────────────────────────
  useLayoutEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    const computeScale = (w: number, _h: number) => {
      // Fullscreen kiosks (stage-plot-front/back) run on dedicated 1920×1080
      // displays — render at native 1:1 so layout coordinates map exactly to
      // physical pixels regardless of browser chrome.
      if (fullscreen) return 1;
      return Math.min(1, w / STAGE_W);
    };
    setScale(computeScale(el.clientWidth, el.clientHeight));
    const obs = new ResizeObserver(([entry]) => {
      const { width: w = 0, height: h = 0 } = entry?.contentRect ?? {};
      if (w > 0) setScale(computeScale(w, h));
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [fullscreen]);

  useEffect(() => {
    if (!fullscreen) return;
    const prev = {
      body: document.body.style.backgroundColor,
      html: document.documentElement.style.backgroundColor,
    };
    document.body.style.backgroundColor = 'transparent';
    document.documentElement.style.backgroundColor = 'transparent';
    return () => {
      document.body.style.backgroundColor = prev.body;
      document.documentElement.style.backgroundColor = prev.html;
    };
  }, [fullscreen]);

  // ── Initial positions ─────────────────────────────────────────────────────────
  useEffect(() => {
    const serverPos    = resolveScenePositions(initialStagePositions, initialStagePositions.activeSceneId);
    const hasServerData = Object.keys(serverPos).length > 0;

    if (hasServerData) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPositions(mergeWithStaging(members, serverPos));
      return;
    }

    let legacy: Positions = {};
    try {
      const raw = localStorage.getItem(LEGACY_POSITIONS_KEY);
      if (raw) legacy = JSON.parse(raw) as Positions;
    } catch { /* ignore */ }

    if (Object.keys(legacy).length > 0) {
      migrateDefaultScene(legacy).catch(() => {});
      localStorage.removeItem(LEGACY_POSITIONS_KEY);
    }

    setPositions(mergeWithStaging(members, legacy));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── New-member detection ──────────────────────────────────────────────────────
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPositions(prev => mergeWithStaging(members, prev));
  }, [members]);

  // ── Drag ─────────────────────────────────────────────────────────────────────
  const drag = useRef<{
    posKey: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-poskey]');
      if (!el) return;
      const posKey = el.dataset['poskey'];
      if (!posKey) return;

      const base = positions[posKey] ?? { x: STAGING_X, y: STAGING_Y };
      e.currentTarget.setPointerCapture(e.pointerId);

      drag.current = {
        posKey,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origX: base.x,
        origY: base.y,
      };

      if (stageRef.current) stageRef.current.style.cursor = 'grabbing';
      setSceneTransition(false);
      setSelected(posKey);
    },
    [positions],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!drag.current) return;
      const { posKey, startClientX, startClientY, origX, origY } = drag.current;
      const dxStage = (e.clientX - startClientX) / scale;
      const dyStage = (e.clientY - startClientY) / scale;
      const newX = reversed ? origX - dxStage : origX + dxStage;
      const newY = reversed ? origY - dyStage : origY + dyStage;
      const snappedX = snapToGrid(Math.max(0, Math.min(STAGE_W - BOX,    newX)));
      const snappedY = snapToGrid(Math.max(0, Math.min(STAGE_H - PUCK_H, newY)));
      setPositions(prev => ({ ...prev, [posKey]: { x: snappedX, y: snappedY } }));
      // Broadcast to other clients at ~20 fps
      const now = performance.now();
      if (now - lastEmitMsRef.current > 50) {
        lastEmitMsRef.current = now;
        socketRef.current?.emit('stage:puck-move', { posKey, x: snappedX, y: snappedY });
      }
    },
    [scale, reversed],
  );

  const handlePointerUp = useCallback(() => {
    if (!drag.current) return;
    drag.current = null;
    if (stageRef.current) stageRef.current.style.cursor = '';
    saveScene(activeSceneIdRef.current, positionsRef.current).catch(() => {});
  }, []);

  // ── Templates ────────────────────────────────────────────────────────────────
  const applyTemplate = useCallback((templateId: string) => {
    const slots = vocalTemplates[templateId] ?? getDefaultSlots(templateId);
    if (slots.length === 0) return;

    const vocalists = membersRef.current
      .filter(m => m.team === 'Vocalists')
      .sort((a, b) => rfNumber(a) - rfNumber(b));

    const newPositions: Record<string, Pos> = {};
    vocalists.forEach((v, i) => {
      const slot = slots[i] ?? slots[slots.length - 1];
      if (slot) newPositions[v.position] = slot;
    });

    const merged = { ...positionsRef.current, ...newPositions };
    setSceneTransition(true);
    setPositions(merged);
    socketRef.current?.emit('stage:bulk-move', { positions: newPositions });
    saveScene(activeSceneIdRef.current, merged).catch(() => {});
    setTimeout(() => setSceneTransition(false), 500);
  }, [vocalTemplates]);

  const handleSaveTemplate = useCallback((templateId: string) => {
    const vocalists = membersRef.current
      .filter(m => m.team === 'Vocalists')
      .sort((a, b) => rfNumber(a) - rfNumber(b));

    const slots: Pos[] = vocalists.map(v =>
      positionsRef.current[v.position] ?? { x: STAGING_X, y: STAGING_Y }
    );

    setVocalTemplates(prev => ({ ...prev, [templateId]: slots }));
    saveVocalTemplate(templateId, slots).catch(() => {});

    setSavedFlash(templateId);
    setTimeout(() => setSavedFlash(prev => (prev === templateId ? null : prev)), 1200);
  }, []);

  // ── Render ───────────────────────────────────────────────────────────────────
  return (
    <div
      className={fullscreen ? undefined : 'w-full select-none'}
      style={fullscreen ? {
        position:   'fixed',
        inset:       0,
        zIndex:      50,
        background: 'transparent',
        display:    'flex',
        alignItems: 'center',
        justifyContent: 'center',
        userSelect: 'none',
        overflow:   'hidden',
      } : undefined}
    >
      <style>{`
        @keyframes breathe {
          0%, 100% { box-shadow: 0 0 8px 2px rgba(16,185,129,0.12); }
          50%       { box-shadow: 0 0 28px 8px rgba(16,185,129,0.32); }
        }
        @keyframes mutePulse {
          0%, 100% { box-shadow: 0 0 10px 3px rgba(239,68,68,0.4), 0 0 30px rgba(239,68,68,0.15); }
          50%       { box-shadow: 0 0 22px 6px rgba(239,68,68,0.7), 0 0 50px rgba(239,68,68,0.3); }
        }
        @keyframes lowBattPulse {
          0%, 100% { box-shadow: 0 0 8px 2px rgba(239,68,68,0.3); }
          50%       { box-shadow: 0 0 20px 5px rgba(239,68,68,0.65); }
        }
      `}</style>

      {/* Header — hidden in fullscreen */}
      {!fullscreen && (
        <div className="flex flex-wrap items-start justify-between gap-3 mb-3 px-1">
          <div>
            {planTitle && <h2 className="text-white font-semibold text-lg leading-tight">{planTitle}</h2>}
            {planDate  && <p className="text-zinc-400 text-sm mt-0.5">{formatDate(planDate)}</p>}
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {selected && positions[selected] && (
              <span
                className="text-xs px-2.5 py-1 rounded-md bg-zinc-900 border border-zinc-700 text-zinc-300 font-mono whitespace-nowrap select-text"
                title="Click to copy"
                onClick={() => {
                  const p = positions[selected];
                  if (p) navigator.clipboard?.writeText(`{ x: ${p.x}, y: ${p.y} }`);
                }}
              >
                <span className="text-zinc-500">{selected}</span>
                {'  '}<span className="text-cyan-400">x:</span>{positions[selected].x}
                {'  '}<span className="text-cyan-400">y:</span>{positions[selected].y}
              </span>
            )}
            {activeSceneId !== 'default' && (
              <span className="text-xs px-2.5 py-1 rounded-full bg-indigo-900 text-indigo-300 border border-indigo-700 font-medium">
                Scene: {activeSceneId}
              </span>
            )}
            <button
              onClick={() => setSelected(null)}
              className={`text-xs px-2.5 py-1.5 rounded-lg transition-colors ${selected ? 'bg-zinc-700 text-zinc-200 hover:bg-zinc-600' : 'bg-zinc-800 text-zinc-500 cursor-not-allowed'}`}
              disabled={!selected}
            >
              Clear
            </button>
            <button
              onClick={() => setReversed(v => !v)}
              className="text-sm font-medium bg-zinc-800 text-white px-3 py-1.5 rounded-lg hover:bg-zinc-700 active:bg-zinc-600 transition-colors"
            >
              {reversed ? '🎤 Stage' : '🎭 Audience'}
            </button>
          </div>
        </div>
      )}

      {/* Vocalist layout templates — hidden in fullscreen */}
      {!fullscreen && (
        <>
          <div className="flex flex-wrap items-center gap-2 mb-2 px-1">
            <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-widest mr-1 select-none w-20 shrink-0">
              VOCAL LAYOUT
            </span>
            {VOCAL_TEMPLATES.map(t => (
              <button
                key={t.id}
                onClick={() => applyTemplate(t.id)}
                className="text-xs px-3 py-1 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-300 hover:bg-zinc-700 active:bg-zinc-600 transition-colors"
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2 mb-3 px-1">
            <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-widest mr-1 select-none w-20 shrink-0">
              SAVE AS
            </span>
            {VOCAL_TEMPLATES.map(t => {
              const flashing = savedFlash === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => handleSaveTemplate(t.id)}
                  className={`text-xs px-3 py-1 rounded-full border transition-colors ${
                    flashing
                      ? 'bg-emerald-700 border-emerald-500 text-white'
                      : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 active:bg-zinc-700'
                  }`}
                >
                  {flashing ? 'Saved!' : t.saveLabel}
                </button>
              );
            })}
          </div>
        </>
      )}

      {/* Scaled stage canvas */}
      <div
        ref={outerRef}
        className={fullscreen ? undefined : 'w-full rounded-xl overflow-hidden border border-zinc-800'}
        style={fullscreen ? {
          position: 'absolute',
          inset:     0,
          overflow: 'hidden',
        } : { height: Math.round(STAGE_H * scale) }}
      >
        <div
          ref={stageRef}
          style={{
            position:           'relative',
            width:               STAGE_W,
            height:              STAGE_H,
            transform:          `scale(${scale})`,
            transformOrigin:    fullscreen ? 'center center' : 'top left',
            ...(fullscreen && {
              left: '50%',
              top:  '50%',
              marginLeft: -(STAGE_W / 2),
              marginTop:  -(STAGE_H / 2),
            }),
            backgroundImage:    fullscreen || backgroundIsStream ? undefined : `url('${stageImage}')`,
            backgroundSize:     'cover',
            backgroundPosition: 'center',
            backgroundColor:    fullscreen ? 'transparent' : '#08080f',
            touchAction:        'none',
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
        >
          {/* MJPEG / streaming background — browser handles frame swaps natively */}
          {backgroundIsStream && (
            <img
              src={stageImage}
              alt=""
              draggable={false}
              style={{
                position:      'absolute',
                inset:          0,
                width:         '100%',
                height:        '100%',
                objectFit:     'cover',
                objectPosition: 'center',
                transform:      backgroundRotateDeg ? `rotate(${backgroundRotateDeg}deg)` : undefined,
                pointerEvents: 'none',
                userSelect:    'none',
                zIndex:         0,
              }}
            />
          )}

          {/* Gradient veil — hidden in fullscreen (transparent OBS mode) */}
          {!fullscreen && (
            <div style={{
              position: 'absolute', inset: 0,
              background: 'linear-gradient(180deg,rgba(0,0,0,0.6) 0%,rgba(0,0,0,0.1) 45%,rgba(0,0,0,0.5) 100%)',
              pointerEvents: 'none', zIndex: 0,
            }} />
          )}

          {/* No-image watermark */}
          {!fullscreen && !stageImage && (
            <span style={{
              position: 'absolute', bottom: 24, left: '50%',
              transform: 'translateX(-50%)',
              color: 'rgba(255,255,255,0.08)', fontSize: 64, fontWeight: 700,
              letterSpacing: '0.2em', pointerEvents: 'none', userSelect: 'none', zIndex: 0,
            }}>
              STAGE
            </span>
          )}

          {/* Staging area label — hidden in fullscreen */}
          {!fullscreen && (
            <div style={{
              position: 'absolute', top: 4, left: '50%', transform: 'translateX(-50%)',
              background: 'rgba(0,0,0,0.5)', color: 'rgba(255,255,255,0.25)', fontSize: 11,
              padding: '3px 14px', borderRadius: 20, pointerEvents: 'none',
              letterSpacing: '0.1em', whiteSpace: 'nowrap', zIndex: 1,
            }}>
              STAGING AREA — drag cards to their positions
            </div>
          )}

          {/* ── Pucks ─────────────────────────────────────────────────────────── */}
          {members.map(member => {
            const posKey = getPosKey(member);
            const base   = positions[posKey] ?? { x: STAGING_X, y: STAGING_Y };
            const displayX = reversed ? STAGE_W - base.x - BOX    : base.x;
            const displayY = reversed ? STAGE_H - base.y - PUCK_H : base.y;

            const rfKey   = member.micAssignment;
            const isMuted = rfKey ? muteByRf[rfKey]      === true : false;
            const battery = rfKey ? (batteryByRf[rfKey]  ?? null) : null;
            const signal  = rfKey ? (signalByRf[rfKey]   ?? null) : null;
            const hwName  = rfKey ? (hwByRf[rfKey]       ?? null) : null;
            const af      = rfKey ? (afByRf[rfKey]       ?? 0)    : 0;
            const lifetime = rfKey ? (lifetimeByRf[rfKey] ?? null) : null;
            const txConn  = rfKey ? (txConnByRf[rfKey]   ?? true) : false;

            const isOffline  = !!rfKey && !txConn;
            const isLowBatt  = battery !== null && battery < 15;
            const isLive     = !!rfKey && txConn && !isMuted;
            const isActive   = isLive && signal !== null && signal > 10;
            const isSelected = selected   === posKey;
            const isHovered  = hoveredKey === posKey;
            const isMismatch = !!(hwName && hwName.toLowerCase().trim() !== member.name.toLowerCase().trim());

            const teamRgb  = getTeamRgb(member.position, member.team);
            const battClr  = batteryColor(battery);
            const photo     = lookupPhoto(photoMap, hwName, member.name);
            const firstName = member.name.split(/\s+/)[0] ?? member.name;

            const auraExpand  = af * 0.3;
            const auraOpacity = isLive ? 0.08 + (af / 100) * 0.42 : 0;

            const puckShadow = isMuted
              ? '0 0 0 1px rgba(239,68,68,0.25)'
              : isSelected
              ? '0 0 0 3px rgba(255,255,255,0.3), 0 6px 24px rgba(0,0,0,0.8)'
              : isLowBatt
              ? undefined
              : isActive
              ? `0 0 ${10 + af * 0.15}px ${2 + af * 0.05}px rgba(${teamRgb},0.22), 0 4px 20px rgba(0,0,0,0.7)`
              : '0 4px 20px rgba(0,0,0,0.7)';

            const puckAnimation = isMuted
              ? undefined
              : isLowBatt && !isSelected
              ? 'lowBattPulse 1.2s ease-in-out infinite'
              : isActive && !isSelected
              ? 'breathe 3.5s ease-in-out infinite'
              : undefined;

            const puckBorder = isMuted
              ? '2px solid rgba(239,68,68,0.95)'
              : isSelected
              ? '2px solid rgba(255,255,255,0.75)'
              : isOffline
              ? '1px solid rgba(255,255,255,0.06)'
              : '1px solid rgba(255,255,255,0.11)';

            return (
              <div
                key={posKey}
                data-poskey={posKey}
                onMouseEnter={() => setHoveredKey(posKey)}
                onMouseLeave={() => setHoveredKey(null)}
                style={{
                  position:   'absolute',
                  left:        0,
                  top:         0,
                  width:       BOX,
                  height:      PUCK_H,
                  transform:  `translate(${displayX}px, ${displayY}px)`,
                  transition:  sceneTransition
                    ? 'transform 400ms cubic-bezier(0.34,1.56,0.64,1)'
                    : undefined,
                  willChange:  sceneTransition ? 'transform' : undefined,
                  cursor:     'grab',
                  userSelect: 'none',
                  zIndex:      isSelected ? 10 : isHovered ? 8 : 2,
                  overflow:   'visible',
                }}
              >
                {/* Aura glow — AF-reactive, soft ellipse behind card */}
                {auraOpacity > 0 && (
                  <div style={{
                    position:      'absolute',
                    left:          -(auraExpand / 2),
                    top:           -(auraExpand / 2),
                    width:          BOX    + auraExpand,
                    height:         PUCK_H + auraExpand,
                    borderRadius:   20,
                    background:    `radial-gradient(ellipse, rgba(${teamRgb},${auraOpacity.toFixed(2)}) 0%, transparent 70%)`,
                    pointerEvents: 'none',
                    transition:    'all 120ms ease-out',
                    zIndex:         0,
                  }} />
                )}

                {/* ── Card body ── */}
                <div style={{
                  position:             'relative',
                  width:                 BOX,
                  height:                PUCK_H,
                  borderRadius:          12,
                  overflow:             'hidden',
                  background:            isMuted
                    ? (fullscreen ? 'rgb(28, 4, 4)'     : 'rgba(28, 4, 4, 0.90)')
                    : isOffline
                    ? (fullscreen ? 'rgb(22, 22, 30)'   : 'rgba(12, 12, 18, 0.78)')
                    : (fullscreen ? 'rgb(6, 10, 22)'    : 'rgba(6, 10, 22, 0.86)'),
                  backdropFilter:       fullscreen ? undefined : 'blur(12px)',
                  WebkitBackdropFilter: fullscreen ? undefined : 'blur(12px)',
                  border:                puckBorder,
                  boxShadow:             puckShadow,
                  animation:             puckAnimation,
                  display:              'flex',
                  flexDirection:        'column',
                  zIndex:                1,
                }}>

                  {/* Team color accent bar */}
                  <div style={{
                    height:     2,
                    flexShrink: 0,
                    background: `linear-gradient(90deg, rgba(${teamRgb},0.9) 0%, rgba(${teamRgb},0.2) 100%)`,
                  }} />

                  {/* Photo background */}
                  {photo && (
                    <div style={{
                      position:           'absolute',
                      inset:               0,
                      backgroundImage:    `url('${photo}')`,
                      backgroundSize:     'cover',
                      backgroundPosition: 'center top',
                      opacity:             0.08,
                      filter:             'saturate(0.2) brightness(0.5)',
                      pointerEvents:      'none',
                    }} />
                  )}

                  {isOffline ? (
                    /* ── Offline state ── */
                    <>
                      {/* Top row: RF position label (always visible) */}
                      <div style={{
                        display:        'flex',
                        justifyContent: 'flex-start',
                        alignItems:     'center',
                        padding:        '4px 8px 0',
                        flexShrink:      0,
                        position:       'relative',
                        zIndex:          1,
                        pointerEvents:  'none',
                      }}>
                        <span style={{
                          fontSize:    10,
                          fontWeight:  700,
                          color:       '#00D4FF',
                          fontFamily: 'ui-monospace, monospace',
                          letterSpacing: '0.05em',
                          overflow:    'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace:  'nowrap',
                          maxWidth:    BOX - 16,
                        }}>
                          {rfKey ?? formatPositionLabel(member.position, member.team)}
                        </span>
                      </div>

                      <div style={{
                        flex:           1,
                        display:        'flex',
                        flexDirection:  'column',
                        alignItems:     'center',
                        justifyContent: 'center',
                        pointerEvents:  'none',
                      }}>
                        <div style={{ fontSize: 9, fontWeight: 800, color: 'rgba(255,255,255,0.45)', letterSpacing: '0.14em', textTransform: 'uppercase' }}>
                          NO LINK
                        </div>
                        <div style={{ fontSize: 20, fontWeight: 800, color: '#fff', marginTop: 3, letterSpacing: '-0.3px', maxWidth: BOX - 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'center' }}>
                          {firstName}
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      {/* ── Top row: RF key + battery % ── */}
                      <div style={{
                        display:        'flex',
                        justifyContent: 'space-between',
                        alignItems:     'center',
                        padding:        '4px 8px 0',
                        flexShrink:      0,
                        position:       'relative',
                        zIndex:          1,
                        pointerEvents:  'none',
                      }}>
                        <span style={{
                          fontSize:    10,
                          fontWeight:  700,
                          color:       '#00D4FF',
                          fontFamily: 'ui-monospace, monospace',
                          letterSpacing: '0.05em',
                          overflow:    'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace:  'nowrap',
                          maxWidth:    (BOX / 2) - 10,
                        }}>
                          {rfKey ?? '—'}
                        </span>
                        {battery !== null && (
                          <span style={{
                            fontSize:    10,
                            fontWeight:  700,
                            color:       battClr,
                            fontFamily: 'ui-monospace, monospace',
                          }}>
                            {battery}%
                          </span>
                        )}
                      </div>

                      {/* ── Hero name / initials ── */}
                      <div style={{
                        flex:           1,
                        display:        'flex',
                        alignItems:     'center',
                        justifyContent: 'center',
                        padding:        '0 8px',
                        position:       'relative',
                        zIndex:          1,
                        pointerEvents:  'none',
                      }}>
                        <div style={{ textAlign: 'center' }}>
                          <div style={{
                            fontSize:      hwName ? 16 : 20,
                            fontWeight:    800,
                            color:         '#fff',
                            letterSpacing: '-0.3px',
                            lineHeight:     1.1,
                            overflow:      'hidden',
                            textOverflow:  'ellipsis',
                            whiteSpace:    'nowrap',
                            maxWidth:       BOX - 16,
                          }}>
                            {hwName?.slice(0, 8) ?? firstName}
                          </div>
                          <div style={{
                            fontSize:      12,
                            color:         `rgba(${teamRgb},0.65)`,
                            letterSpacing: '0.04em',
                            marginTop:     2,
                            overflow:      'hidden',
                            textOverflow:  'ellipsis',
                            whiteSpace:    'nowrap',
                            maxWidth:       BOX - 16,
                          }}>
                            {formatPositionLabel(member.position, member.team)}
                          </div>
                        </div>
                      </div>

                      {/* ── Bottom: battery bar + signal bar ── */}
                      <div style={{
                        padding:       '0 8px 7px',
                        flexShrink:     0,
                        display:       'flex',
                        flexDirection: 'column',
                        gap:            3,
                        position:      'relative',
                        zIndex:         1,
                        pointerEvents: 'none',
                      }}>
                        {battery !== null && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                            {/* Battery fill bar */}
                            <div style={{
                              flex:         1,
                              height:       5,
                              background:  'rgba(255,255,255,0.08)',
                              borderRadius: 3,
                              overflow:    'hidden',
                            }}>
                              <div style={{
                                height:       '100%',
                                width:        `${battery}%`,
                                background:    battClr,
                                borderRadius:  3,
                                transition:   'width 0.8s ease, background-color 0.6s ease',
                              }} />
                            </div>
                            {/* Lifetime readout */}
                            {lifetime !== null && (
                              <span style={{
                                fontSize:    9,
                                fontWeight:  700,
                                color:       battClr,
                                fontFamily: 'ui-monospace, monospace',
                                lineHeight:  1,
                                flexShrink:  0,
                                opacity:     0.9,
                              }}>
                                {lifetime}m
                              </span>
                            )}
                          </div>
                        )}

                        {/* Signal fill bar */}
                        {signal !== null && (
                          <div style={{
                            height:       4,
                            background:  'rgba(0,212,255,0.12)',
                            borderRadius: 2,
                            overflow:    'hidden',
                          }}>
                            <div style={{
                              height:       '100%',
                              width:        `${signal}%`,
                              background:  'rgba(0,212,255,0.75)',
                              borderRadius: 2,
                              transition:  'width 0.4s ease',
                            }} />
                          </div>
                        )}
                      </div>

                      {/* Mute label — small, bottom-anchored, name still dominant */}
                      {isMuted && (
                        <div style={{
                          position:      'absolute',
                          bottom:         5,
                          left:           0,
                          right:          0,
                          display:       'flex',
                          justifyContent: 'center',
                          pointerEvents: 'none',
                          zIndex:         4,
                        }}>
                          <span style={{
                            fontSize:      7,
                            fontWeight:    700,
                            letterSpacing: '0.18em',
                            color:         'rgba(239,68,68,0.6)',
                            textTransform: 'uppercase',
                          }}>
                            MUTE
                          </span>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Hover tooltip */}
                {isHovered && (hwName || rfKey) && (
                  <div style={{
                    position:             'absolute',
                    top:                   PUCK_H + 10,
                    left:                 '50%',
                    transform:            'translateX(-50%)',
                    background:           'rgba(4, 8, 18, 0.96)',
                    backdropFilter:       'blur(8px)',
                    WebkitBackdropFilter: 'blur(8px)',
                    border:               `1px solid ${isMismatch ? 'rgba(245,158,11,0.6)' : 'rgba(0,212,255,0.18)'}`,
                    borderRadius:          8,
                    padding:              '6px 10px',
                    minWidth:              130,
                    textAlign:            'center',
                    pointerEvents:        'none',
                    zIndex:                100,
                    whiteSpace:           'nowrap',
                  }}>
                    <div style={{ fontSize: 9, color: 'rgba(0,212,255,0.55)', letterSpacing: '0.1em', marginBottom: 3, textTransform: 'uppercase' }}>
                      Hardware
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: isMismatch ? '#f59e0b' : '#fff' }}>
                      {hwName ?? '—'}
                    </div>
                    {isMismatch && (
                      <div style={{ fontSize: 9, color: 'rgba(245,158,11,0.7)', marginTop: 3 }}>
                        PCO: {member.name}
                      </div>
                    )}
                    {battery !== null && (
                      <div style={{ fontSize: 8, color: battClr, marginTop: 4, fontFamily: 'monospace' }}>
                        {battery}% {lifetime !== null ? `· ${lifetime}m` : ''}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {/* View indicator — hidden in fullscreen */}
          {!fullscreen && (
            <div style={{
              position:      'absolute',
              bottom:         14,
              left:          '50%',
              transform:     'translateX(-50%)',
              background:    'rgba(0,0,0,0.45)',
              color:         'rgba(255,255,255,0.38)',
              fontSize:       12,
              padding:       '4px 14px',
              borderRadius:   20,
              pointerEvents: 'none',
              letterSpacing: '0.07em',
              whiteSpace:    'nowrap',
              zIndex:         1,
            }}>
              {reversed ? '🎤 STAGE VIEW — audience is in front of you' : '🎭 AUDIENCE VIEW'}
            </div>
          )}
        </div>
      </div>

      {/* Legend — hidden in fullscreen */}
      {!fullscreen && (
        <div className="mt-3 px-1 space-y-1.5">
          {(['Vocalists', 'Band'] as const).map(team => {
            const teamMembers = members.filter(m => m.team === team);
            if (teamMembers.length === 0) return null;
            return (
              <div key={team} className="flex flex-wrap items-center gap-1.5">
                <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-widest w-16 shrink-0">
                  {team}
                </span>
                {teamMembers.map(m => {
                  const pk  = getPosKey(m);
                  const lbl = m.micAssignment ? `${m.micAssignment} · ${m.name}` : m.position;
                  return (
                    <button
                      key={pk}
                      onClick={() => setSelected(s => (s === pk ? null : pk))}
                      className={`text-xs px-2.5 py-1 rounded-full border font-medium transition-colors ${
                        selected === pk
                          ? 'bg-amber-400 border-amber-300 text-amber-900'
                          : 'bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700'
                      }`}
                    >
                      {lbl}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
