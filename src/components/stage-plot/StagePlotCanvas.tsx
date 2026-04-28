'use client';

import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useLayoutEffect,
} from 'react';

// ─── SSC socket payload (only fields used here) ───────────────────────────────

interface SscUpdate {
  receiverIp: string;
  channel: 1 | 2;
  mute: boolean | null;
  battery: number | null;
  signal: number | null;
  txName: string | null;
}

// ─── Stage constants ───────────────────────────────────────────────────────────

const STAGE_W = 1920;
const STAGE_H = 1080;
const BOX     = 80;
const GRID    = 20; // snap-to-grid size (px in stage-space)

const STAGING_X    = 40;
const STAGING_Y    = 24;
const STAGING_COLS = 12;
const STAGING_GAP  = BOX + 20;

// v2: keyed by PCO position name (stable week-to-week) instead of RF number
const POSITIONS_KEY = 'stage-plot-positions-v2';

// ─── Types ────────────────────────────────────────────────────────────────────

type Pos       = { x: number; y: number };
type Positions = Record<string, Pos>;

export interface StageMember {
  id: string;
  name: string;
  position: string;           // PCO position name, e.g. "Lead Vocal", "Drums"
  team: 'Vocalists' | 'Band';
  micAssignment: string | null;
}

interface Props {
  members: StageMember[];
  stageImage: string;
  planTitle: string;
  planDate: string;
  ipChannelToRf: Record<string, string>;
}

// ─── Pure helpers ──────────────────────────────────────────────────────────────

function getPosKey(member: StageMember): string {
  // Position name is the stable persistence key; it's consistent week-to-week
  return member.position;
}

interface MicColors { bg: string; fg: string }

function getMicColors(position: string, team: 'Vocalists' | 'Band'): MicColors {
  // Color coding only applies to Band — Vocalists are always gold to prevent
  // "Bass Vocalist" from turning purple
  if (team === 'Band') {
    const p = position.trim().toLowerCase();
    if (p.includes('eg') || p.includes('electric') || p.includes('acoustic'))
      return { bg: 'rgba(252,140,140,0.92)', fg: '#2a0000' };
    if (p.includes('bass') || p.includes('drum'))
      return { bg: 'rgba(128,0,128,1)',      fg: '#fff'    };
    if (p.includes('piano') || p.includes('keys'))
      return { bg: 'rgba(122,251,122,0.95)', fg: '#0a1a00' };
  }
  return { bg: 'rgba(255,210,60,0.93)', fg: '#1a1000' };
}

function getInitials(name: string): string {
  return name
    .split(/[\s-]+/)
    .map(n => n[0] ?? '')
    .filter(Boolean)
    .join('')
    .toUpperCase()
    .slice(0, 3);
}

function formatDate(iso: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    });
  } catch { return iso; }
}

function snapToGrid(v: number): number {
  return Math.round(v / GRID) * GRID;
}

// Merges saved positions with new members, placing unknowns in the staging area.
// Does not overwrite any existing saved position.
function mergeWithStaging(members: StageMember[], existing: Positions): Positions {
  const result = { ...existing };
  let stagingIdx = 0;
  for (const member of members) {
    const key = getPosKey(member);
    if (!result[key]) {
      const col = stagingIdx % STAGING_COLS;
      const row = Math.floor(stagingIdx / STAGING_COLS);
      result[key] = {
        x: STAGING_X + col * STAGING_GAP,
        y: STAGING_Y + row * STAGING_GAP,
      };
      stagingIdx++;
    }
  }
  return result;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function StagePlotCanvas({
  members,
  stageImage,
  planTitle,
  planDate,
  ipChannelToRf,
}: Props) {
  const outerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const [scale,      setScale]      = useState(1);
  const [reversed,   setReversed]   = useState(true);
  const [positions,  setPositions]  = useState<Positions>({});
  const [selected,   setSelected]   = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  // Live SSC data keyed by RF number
  const [muteByRf,    setMuteByRf]    = useState<Record<string, boolean | null>>({});
  const [batteryByRf, setBatteryByRf] = useState<Record<string, number | null>>({});
  const [signalByRf,  setSignalByRf]  = useState<Record<string, number | null>>({});
  const [hwByRf,      setHwByRf]      = useState<Record<string, string | null>>({});

  const ipChannelToRfRef = useRef(ipChannelToRf);
  useEffect(() => { ipChannelToRfRef.current = ipChannelToRf; }, [ipChannelToRf]);

  // ── Socket.io ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('ssc:update', (u: SscUpdate) => {
        const rfKey = ipChannelToRfRef.current[`${u.receiverIp}:${u.channel}`];
        if (!rfKey) return;
        setMuteByRf(prev    => ({ ...prev, [rfKey]: u.mute    }));
        setBatteryByRf(prev => ({ ...prev, [rfKey]: u.battery }));
        setSignalByRf(prev  => ({ ...prev, [rfKey]: u.signal  }));
        setHwByRf(prev      => ({ ...prev, [rfKey]: u.txName  }));
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  // ── Scale ────────────────────────────────────────────────────────────────────
  useLayoutEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    setScale(Math.min(1, el.clientWidth / STAGE_W));
    const obs = new ResizeObserver(([entry]) => {
      const w = entry?.contentRect.width ?? 0;
      if (w > 0) setScale(Math.min(1, w / STAGE_W));
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // ── Initial positions from localStorage ──────────────────────────────────────
  // useEffect (not useLayoutEffect) runs after hydration — no SSR mismatch
  useEffect(() => {
    let saved: Positions = {};
    try {
      const raw = localStorage.getItem(POSITIONS_KEY);
      if (raw) saved = JSON.parse(raw) as Positions;
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPositions(mergeWithStaging(members, saved));
  // Intentionally empty: runs once after mount to read browser localStorage
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── New member detection — add latecomers to staging without disturbing saved spots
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

      // In reversed mode the display is flipped 180°:
      // moving right (+dxStage) decreases base.x, which increases displayX. ✓
      const newX = reversed ? origX - dxStage : origX + dxStage;
      const newY = reversed ? origY - dyStage : origY + dyStage;

      setPositions(prev => ({
        ...prev,
        [posKey]: {
          x: snapToGrid(Math.max(0, Math.min(STAGE_W - BOX, newX))),
          y: snapToGrid(Math.max(0, Math.min(STAGE_H - BOX, newY))),
        },
      }));
    },
    [scale, reversed],
  );

  const handlePointerUp = useCallback(() => {
    if (!drag.current) return;
    drag.current = null;
    if (stageRef.current) stageRef.current.style.cursor = '';
    setPositions(prev => {
      try { localStorage.setItem(POSITIONS_KEY, JSON.stringify(prev)); }
      catch { /* quota exceeded or private browsing */ }
      return prev;
    });
  }, []);

  // ── Render ───────────────────────────────────────────────────────────────────
  return (
    <div className="w-full select-none">
      <style>{`
        @keyframes redPulse {
          0%, 100% { box-shadow: 0 0 6px rgba(220,38,38,0.3), 0 0 0 2px rgba(220,38,38,0.6); }
          50%       { box-shadow: 0 0 22px rgba(220,38,38,1),  0 0 0 3px rgba(220,38,38,1);   }
        }
      `}</style>

      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3 px-1">
        <div>
          {planTitle && (
            <h2 className="text-white font-semibold text-lg leading-tight">{planTitle}</h2>
          )}
          {planDate && (
            <p className="text-zinc-400 text-sm mt-0.5">{formatDate(planDate)}</p>
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            onClick={() => setSelected(null)}
            className={`text-xs px-2.5 py-1.5 rounded-lg transition-colors ${
              selected
                ? 'bg-zinc-700 text-zinc-200 hover:bg-zinc-600'
                : 'bg-zinc-800 text-zinc-500 cursor-not-allowed'
            }`}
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

      {/* Scaled stage canvas */}
      <div
        ref={outerRef}
        className="w-full rounded-xl overflow-hidden border border-zinc-800"
        style={{ height: Math.round(STAGE_H * scale) }}
      >
        <div
          ref={stageRef}
          style={{
            position:           'relative',
            width:               STAGE_W,
            height:              STAGE_H,
            transform:          `scale(${scale})`,
            transformOrigin:    'top left',
            backgroundImage:    `url('${stageImage}')`,
            backgroundSize:     'cover',
            backgroundPosition: 'center',
            backgroundColor:    '#0d0d0d',
            touchAction:        'none',
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
        >
          {/* Gradient veil */}
          <div
            style={{
              position:      'absolute',
              inset:          0,
              background:    'linear-gradient(180deg,rgba(0,0,0,0.55) 0%,rgba(0,0,0,0.15) 45%,rgba(0,0,0,0.45) 100%)',
              pointerEvents: 'none',
              zIndex:         0,
            }}
          />

          {/* No-image label */}
          {!stageImage && (
            <span
              style={{
                position:      'absolute',
                bottom:         24,
                left:          '50%',
                transform:     'translateX(-50%)',
                color:         'rgba(255,255,255,0.12)',
                fontSize:       64,
                fontWeight:     700,
                letterSpacing: '0.2em',
                pointerEvents: 'none',
                userSelect:    'none',
                zIndex:         0,
              }}
            >
              STAGE
            </span>
          )}

          {/* Staging area label */}
          <div
            style={{
              position:      'absolute',
              top:            4,
              left:          '50%',
              transform:     'translateX(-50%)',
              background:    'rgba(0,0,0,0.5)',
              color:         'rgba(255,255,255,0.28)',
              fontSize:       11,
              padding:       '3px 14px',
              borderRadius:   20,
              pointerEvents: 'none',
              letterSpacing: '0.1em',
              whiteSpace:    'nowrap',
              zIndex:         1,
            }}
          >
            STAGING AREA — drag pucks to their positions
          </div>

          {/* Pucks */}
          {members.map(member => {
            const posKey   = getPosKey(member);
            const base     = positions[posKey] ?? { x: STAGING_X, y: STAGING_Y };
            const displayX = reversed ? STAGE_W - base.x - BOX : base.x;
            const displayY = reversed ? STAGE_H - base.y - BOX : base.y;

            const { bg, fg } = getMicColors(member.position, member.team);
            const isSelected = selected   === posKey;
            const isHovered  = hoveredKey === posKey;

            // Live SSC state
            const rfKey      = member.micAssignment;
            const isMuted    = rfKey ? muteByRf[rfKey]    === true : false;
            const battery    = rfKey ? (batteryByRf[rfKey] ?? null) : null;
            const signal     = rfKey ? (signalByRf[rfKey]  ?? null) : null;
            const hwName     = rfKey ? (hwByRf[rfKey]      ?? null) : null;

            const isLowBattery = battery !== null && battery < 15;
            // Active: mic is on, has signal, not muted
            const isActive     = !!(rfKey && !isMuted && signal !== null && signal > 10);
            const isMismatch   = !!(hwName && hwName.toLowerCase().trim() !== member.name.toLowerCase().trim());

            const initials = getInitials(member.name);
            const label    = rfKey ?? member.position.toUpperCase();

            // Build puck styles from priority: selected > low-battery > active > normal
            const border = isSelected
              ? '3px solid #fff'
              : isLowBattery
              ? '2px solid rgba(220,38,38,0.9)'
              : '2px solid rgba(0,0,0,0.22)';

            const boxShadow = isSelected
              ? '0 0 0 4px rgba(255,255,255,0.28), 0 4px 16px rgba(0,0,0,0.65)'
              : isLowBattery
              ? undefined                            // @keyframes redPulse handles this
              : isActive
              ? '0 0 0 3px rgba(255,255,255,0.85), 0 0 28px rgba(255,255,255,0.5), 0 2px 8px rgba(0,0,0,0.6)'
              : '0 2px 8px rgba(0,0,0,0.55)';

            const animation = !isSelected && isLowBattery
              ? 'redPulse 1.2s ease-in-out infinite'
              : undefined;

            return (
              <div
                key={posKey}
                data-poskey={posKey}
                onMouseEnter={() => setHoveredKey(posKey)}
                onMouseLeave={() => setHoveredKey(null)}
                style={{
                  position:       'absolute',
                  left:            0,
                  top:             0,
                  width:           BOX,
                  height:          BOX,
                  transform:      `translate(${displayX}px, ${displayY}px)`,
                  backgroundColor: bg,
                  borderRadius:   '50%',
                  display:        'flex',
                  flexDirection:  'column',
                  alignItems:     'center',
                  justifyContent: 'center',
                  cursor:         'grab',
                  userSelect:     'none',
                  border,
                  boxShadow,
                  animation,
                  zIndex:          isSelected ? 10 : isHovered ? 8 : 2,
                  overflow:       'visible', // allow tooltip to extend beyond circle
                }}
              >
                {/* Initials */}
                <span
                  style={{
                    fontSize:      22,
                    fontWeight:    700,
                    color:         fg,
                    lineHeight:    1,
                    letterSpacing: '-0.5px',
                    pointerEvents: 'none',
                  }}
                >
                  {initials}
                </span>

                {/* RF / position label */}
                <span
                  style={{
                    fontSize:      10,
                    fontWeight:    600,
                    color:         fg,
                    opacity:       0.82,
                    marginTop:     2,
                    pointerEvents: 'none',
                    maxWidth:      BOX - 6,
                    overflow:      'hidden',
                    textOverflow:  'ellipsis',
                    whiteSpace:    'nowrap',
                    textAlign:     'center',
                  }}
                >
                  {label}
                </span>

                {/* Mute overlay */}
                {isMuted && (
                  <div
                    style={{
                      position:        'absolute',
                      inset:            0,
                      borderRadius:    '50%',
                      backgroundColor: 'rgba(220,38,38,0.82)',
                      display:         'flex',
                      alignItems:      'center',
                      justifyContent:  'center',
                      pointerEvents:   'none',
                    }}
                  >
                    <svg width="38" height="38" viewBox="0 0 38 38" fill="none">
                      <line x1="10" y1="10" x2="28" y2="28" stroke="white" strokeWidth="4" strokeLinecap="round"/>
                      <line x1="28" y1="10" x2="10" y2="28" stroke="white" strokeWidth="4" strokeLinecap="round"/>
                    </svg>
                  </div>
                )}

                {/* Mute status dot — green = live, red = muted */}
                {rfKey && (
                  <div
                    style={{
                      position:        'absolute',
                      top:              6,
                      right:            6,
                      width:            10,
                      height:           10,
                      borderRadius:    '50%',
                      backgroundColor: isMuted ? 'rgba(220,38,38,0.95)' : 'rgba(34,197,94,0.95)',
                      border:          '1.5px solid rgba(0,0,0,0.35)',
                      pointerEvents:   'none',
                      zIndex:           30,
                    }}
                  />
                )}

                {/* Battery — 4-segment vertical bar chart (left of puck) */}
                {battery !== null && (
                  <div
                    style={{
                      position:      'absolute',
                      left:          -14,
                      top:           '50%',
                      transform:     'translateY(-50%)',
                      display:       'flex',
                      flexDirection: 'column-reverse',
                      gap:            2,
                      pointerEvents: 'none',
                    }}
                  >
                    {([0, 25, 50, 75] as const).map((threshold, seg) => {
                      const filled = battery > threshold;
                      const color  = battery < 15 ? 'rgba(220,38,38,0.9)'
                                   : battery < 40 ? 'rgba(245,158,11,0.9)'
                                   : 'rgba(34,197,94,0.9)';
                      return (
                        <div
                          key={seg}
                          style={{
                            width:           6,
                            height:          8,
                            borderRadius:    1,
                            backgroundColor: filled ? color : 'rgba(255,255,255,0.14)',
                          }}
                        />
                      );
                    })}
                  </div>
                )}

                {/* Signal — 3-segment staircase bars (right of puck) */}
                {signal !== null && (
                  <div
                    style={{
                      position:   'absolute',
                      right:      -22,
                      bottom:      8,
                      display:    'flex',
                      alignItems: 'flex-end',
                      gap:         2,
                      pointerEvents: 'none',
                    }}
                  >
                    {([8, 14, 20] as const).map((h, seg) => {
                      const filled = signal > seg * 34;
                      const color  = signal >= 67 ? 'rgba(34,197,94,0.9)'
                                   : signal >= 34 ? 'rgba(245,158,11,0.9)'
                                   : 'rgba(220,38,38,0.9)';
                      return (
                        <div
                          key={seg}
                          style={{
                            width:           5,
                            height:          h,
                            borderRadius:    1,
                            backgroundColor: filled ? color : 'rgba(255,255,255,0.14)',
                          }}
                        />
                      );
                    })}
                  </div>
                )}

                {/* Hardware name tooltip on hover */}
                {isHovered && hwName && (
                  <div
                    style={{
                      position:   'absolute',
                      top:         BOX + 8,
                      left:       '50%',
                      transform:  'translateX(-50%)',
                      background: 'rgba(10,10,10,0.95)',
                      border:     `1px solid ${isMismatch ? 'rgba(245,158,11,0.6)' : 'rgba(255,255,255,0.1)'}`,
                      borderRadius: 8,
                      padding:    '6px 10px',
                      minWidth:    130,
                      textAlign:  'center',
                      pointerEvents: 'none',
                      zIndex:      100,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <div style={{ fontSize: 9, color: 'rgba(255,255,255,0.35)', letterSpacing: '0.08em', marginBottom: 3, textTransform: 'uppercase' }}>
                      Hardware Name
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: isMismatch ? '#f59e0b' : '#fff' }}>
                      {hwName}
                    </div>
                    {isMismatch && (
                      <div style={{ fontSize: 9, color: 'rgba(245,158,11,0.7)', marginTop: 3 }}>
                        PCO: {member.name}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {/* View indicator */}
          <div
            style={{
              position:      'absolute',
              bottom:         14,
              left:          '50%',
              transform:     'translateX(-50%)',
              background:    'rgba(0,0,0,0.45)',
              color:         'rgba(255,255,255,0.45)',
              fontSize:       12,
              padding:       '4px 14px',
              borderRadius:   20,
              pointerEvents: 'none',
              letterSpacing: '0.07em',
              whiteSpace:    'nowrap',
              zIndex:         1,
            }}
          >
            {reversed ? '🎤 STAGE VIEW — audience is in front of you' : '🎭 AUDIENCE VIEW'}
          </div>
        </div>
      </div>

      {/* Legend — grouped by team */}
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
    </div>
  );
}
