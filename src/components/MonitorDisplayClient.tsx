'use client';

import { useState, useEffect, useRef, useLayoutEffect, useMemo, memo } from 'react';
import type { CardState } from '@/app/micboard/MicboardClient';
import type { SongAssignment } from '@/lib/pco';
import { loadDisplayDataAction } from '@/app/actions/displays';
import {
  MONITOR_DESIGN_WIDTH,
  type MonitorUiConfig,
  type PeopleUiConfig,
  type UiConfig,
} from '@/config/uiDefaults';

function getNameForms(name: string): string[] {
  if (!name) return [];
  const clean = name.replace(/\.$/, '').replace(/_/g, ' ').trim().toLowerCase();
  const parts = clean.split(/\s+/);
  const forms: string[] = [clean];
  if (parts.length >= 2 && parts[1]) forms.push(`${parts[0]} ${parts[1][0]}`);
  if (parts[0]) forms.push(parts[0]);
  return [...new Set(forms)];
}

function leaderMatchesCard(leader: string, cardName: string, hwName: string, nickname?: string): boolean {
  const l = leader.trim().toLowerCase();
  if (l.length <= 1) return false;
  // Primary: direct match against receiver hardware name
  if (hwName && hwName.trim().toLowerCase() === l) return true;
  // Secondary: name forms (PCO name, nickname) for cases without a programmed hw name
  const cardForms = new Set([
    ...getNameForms(cardName),
    ...(nickname ? getNameForms(nickname) : []),
  ]);
  return getNameForms(leader).some(f => f.length > 1 && cardForms.has(f));
}

// ─── Canvas / Card constants ───────────────────────────────────────────────────
// Card *width* (and the pixel sizes derived from it) is editable per-monitor on
// the /config page. `computeSizes(cardWidthPx)` turns that one number into the
// full geometry; computeSizes(187) reproduces the original design exactly. Card
// height is fixed to the canvas height.

const CANVAS_W = 1920;
const CANVAS_H = 1080;
const CARD_H   = 1075;
const CARD_GAP = 5;

interface CardSizes {
  px: (v: number) => number;
  CARD_W: number;
  CARD_H: number;
  CARD_STRIDE: number;
  RING_SIZE: number;
  RING_CX: number;
  RING_CY: number;
  BATT_R: number;
  RSQI_R: number;
  BATT_C: number;
  RSQI_C: number;
}

// Derive all width-related geometry from the configured card width. Everything
// keeps the same visual proportions as `cardWidthPx` changes.
function computeSizes(cardWidthPx: number): CardSizes {
  const scale     = cardWidthPx / MONITOR_DESIGN_WIDTH;
  const px        = (v: number) => Math.round(v * scale);
  const RING_SIZE = px(210); // SVG viewport (square — scales uniformly)
  const BATT_R    = Math.round(RING_SIZE * (94 / 210));
  const RSQI_R    = Math.round(RING_SIZE * (76 / 210));
  return {
    px,
    CARD_W:      cardWidthPx,
    CARD_H,
    CARD_STRIDE: cardWidthPx + CARD_GAP,
    RING_SIZE,
    RING_CX:     RING_SIZE / 2,
    RING_CY:     RING_SIZE / 2,
    BATT_R,
    RSQI_R,
    BATT_C: 2 * Math.PI * BATT_R,
    RSQI_C: 2 * Math.PI * RSQI_R,
  };
}

// Cards anchor at the left edge of the canvas (RF1 at x = 0) with a fixed gap
// between them. As card width shrinks, the row shrinks on the *right*, leaving
// blank canvas there for the optional right info panel.
function computeCardOffsets(n: number, stride: number): number[] {
  return Array.from({ length: n }, (_, i) => i * stride);
}

const SPARKLINE_MAX = 60;
const SILHOUETTE    = '/images/silhouette.png';

// ─── Types ─────────────────────────────────────────────────────────────────────

type MuteConfig = 'off' | 'rf_mute' | 'af_mute' | null;

interface SscUpdate {
  receiverIp: string;
  channel: 1 | 2;
  battery: number | null;
  mute: boolean | null;
  rxMute?: boolean | null;
  txMute?: boolean | null;
  muteConfig?: MuteConfig;
  signal: number | null;
  txConnected: boolean;
  txName: string | null;
  activeAntenna: 'A' | 'B' | null;
  af?: number | null;
  batteryLifetime?: number | null;
  frequency?: number | null;
}

// Priority hierarchy from EW-DX Companion module:
// 1. offline              → null  (no badge shown)
// 2. muteConfig = 'off'  → 'MUTE DISABLED'  (receiver locked the TX mute switch)
// 3. rxMute = true        → 'MUTED'          (receiver output muted)
// 4. txMute = true        → 'MUTED'          (TX hardware button)
// 5. rxMute = false       → 'LIVE'
// else                    → null  (data not yet received)
function getMuteLabel(
  offline: boolean,
  rx: boolean | null,
  tx: boolean | null,
  config: MuteConfig,
): 'LIVE' | 'MUTED' | 'MUTE DISABLED' | null {
  if (offline)          return null;
  if (config === 'off') return 'MUTE DISABLED';
  if (rx === true)      return 'MUTED';
  if (tx === true)      return 'MUTED';
  if (rx === false)     return 'LIVE';
  return null;
}

interface Props {
  initialCards: CardState[];
  ipChannelToRf: Record<string, string>;
  bgImage: string;
  photoMap: Record<string, string[]>;
  songAssignments: SongAssignment[];
  /** Which monitor this instance is — selects its slice of the live config. */
  monitorKey: 'monitor1' | 'monitor2';
  /** Initial sizing config (server-rendered); updated live via socket. */
  monitorConfig: MonitorUiConfig;
  /** Initial people-photo config (server-rendered); updated live via socket. */
  peopleConfig: PeopleUiConfig;
  /**
   * Optional info panel rendered to the right of the last card on the canvas.
   * Sized to fill the remaining width up to the canvas edge. Auto-hides when
   * the leftover space falls below RIGHT_PANEL_MIN_WIDTH (so the cards aren't
   * crowded). Pass any client/server React node — its own height matches the
   * full card height.
   */
  rightPanel?: React.ReactNode;
}

/** Minimum width (stage-space px) for the right info panel to render. */
const RIGHT_PANEL_MIN_WIDTH = 200;
/** Gap between the last card and the right panel. */
const RIGHT_PANEL_GAP = 8;

// ─── Helpers ───────────────────────────────────────────────────────────────────

// "John Doe" → "John D."   "Alan_R" → "Alan R."   "Acoustic" → "Acoustic"
function formatDisplayName(raw: string): string {
  if (!raw) return '';
  const underscored = raw.match(/^([A-Za-z]+)_([A-Za-z])$/);
  if (underscored) return `${underscored[1]} ${underscored[2].toUpperCase()}.`;
  const parts = raw.trim().split(/\s+/);
  if (parts.length >= 2 && (parts[parts.length - 1]?.length ?? 0) > 1) {
    return `${parts[0]} ${parts[parts.length - 1][0]!.toUpperCase()}.`;
  }
  return raw;
}

function formatFrequency(hz: number | null): string {
  if (!hz) return '';
  const mhz = hz > 1_000_000 ? hz / 1_000_000 : hz > 1_000 ? hz / 1_000 : hz;
  return `${mhz.toFixed(3)} MHz`;
}

function batteryColor(pct: number | null): string {
  if (pct === null) return 'rgba(255,255,255,0.18)';
  if (pct >= 60) return '#10B981';
  if (pct >= 40) return '#F59E0B';
  if (pct >= 20) return '#F97316';
  return '#EF4444';
}

// ─── Sparkline ─────────────────────────────────────────────────────────────────

function Sparkline({ history, width, height }: { history: number[]; width: number; height: number }) {
  if (history.length < 2) return (
    <div style={{ width, height, background: 'rgba(0,212,255,0.04)', borderRadius: 4 }} />
  );
  const pts = history
    .map((v, i) => {
      const x = (i / (history.length - 1)) * width;
      const y = height - (v / 100) * height;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const area = `0,${height} ${pts} ${width},${height}`;
  return (
    <svg width={width} height={height} style={{ display: 'block', borderRadius: 3 }}>
      <polygon points={area} fill="rgba(0,212,255,0.07)" />
      <polyline
        points={pts}
        fill="none"
        stroke="#00D4FF"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── HUD Card ──────────────────────────────────────────────────────────────────

interface HUDCardProps {
  card: CardState;
  xIndex: number;
  /** Pre-computed left offset (stage-space px) — replaces the static lookup. */
  xPos: number;
  /** Width-derived geometry for the current configured card size. */
  sizes: CardSizes;
  /** Uniform photo zoom applied to the singer image. */
  photoScale: number;
  af: number;
  lifetime: number | null;
  signalHistory: number[];
  rxMute: boolean | null;
  txMute: boolean | null;
  muteConfig: MuteConfig;
  frequency: number | null;
  photoMap: Record<string, string[]>;
  songAssignments: SongAssignment[];
}

const HUDMonitorCard = memo(function HUDMonitorCard({
  card, xIndex, xPos, sizes, photoScale, af, lifetime, signalHistory, rxMute, txMute, muteConfig, frequency, photoMap, songAssignments,
}: HUDCardProps) {
  const { px, CARD_W, CARD_H, RING_SIZE, RING_CX, RING_CY, BATT_R, RSQI_R, BATT_C, RSQI_C } = sizes;
  const matchedSongs = songAssignments.filter(sa => leaderMatchesCard(sa.leader, card.name, card.hardwareName, card.nickname));
  const offline    = !card.txConnected;
  const muted      = card.mute === true;
  const muteLabel  = getMuteLabel(offline, rxMute, txMute, muteConfig);
  const battery    = card.battery;
  const signal     = card.signal;
  const battClr    = batteryColor(battery);
  const displayName = formatDisplayName(card.hardwareName || card.name || card.rfKey);

  // Photo: direct → lowercase → canonical (lowercase + underscores→spaces)
  const hw        = card.hardwareName;
  const canonical = hw.toLowerCase().replace(/_/g, ' ');
  const photosArr = hw
    ? (photoMap[hw] ?? photoMap[hw.toLowerCase()] ?? photoMap[canonical] ?? null)
    : null;
  const photos      = photosArr && photosArr.length > 0 ? photosArr : [SILHOUETTE];
  const isSilhouette = photos[0] === SILHOUETTE;

  const [photoIdx, setPhotoIdx] = useState(0);
  useEffect(() => {
    if (photos.length <= 1) return;
    const timer = setInterval(
      () => setPhotoIdx(i => (i + 1) % photos.length),
      25000 + xIndex * 700,
    );
    return () => clearInterval(timer);
  // photos.length is stable per card; xIndex never changes
  }, [photos.length, xIndex]);

  const isMismatch = !!(card.name && card.hardwareName &&
    card.hardwareName.toLowerCase().trim() !== card.name.slice(0, 8).toLowerCase().trim());

  // AF aura — golden spotlight, expands with af level
  const auraOpacity = (muted || offline) ? 0 : 0.04 + (af / 100) * 0.38;
  const auraSize    = 180 + af * 1.8; // 180px → 360px at full AF

  const battOffset = battery !== null ? BATT_C * (1 - battery / 100) : BATT_C;
  const rsqiOffset = signal  !== null ? RSQI_C * (1 - signal  / 100) : RSQI_C;

  return (
    <div
      style={{
        position:             'absolute',
        left:                  xPos,
        bottom:                0,
        width:                 CARD_W,
        height:                CARD_H,
        borderRadius:          16,
        overflow:             'hidden',
        display:              'flex',
        flexDirection:        'column',
        background:           'rgba(255,255,255,0.05)',
        backdropFilter:       'blur(20px)',
        WebkitBackdropFilter: 'blur(20px)',
        border:                (muted && !offline)
          ? '1px solid rgba(239,68,68,0.7)'
          : isMismatch
          ? '1px solid rgba(245,158,11,0.55)'
          : '1px solid rgba(255,255,255,0.10)',
        animation:             (muted && !offline) ? 'mutePulse 1.8s ease-in-out infinite' : undefined,
        zIndex:                (muted && !offline) ? 1 : 2,
      }}
    >

      {/* ── TOP DATA SECTION ── */}
      <div style={{
        flexShrink:  0,
        padding:    `14px ${px(14)}px 10px`,
        background: 'rgba(0,0,0,0.35)',
      }}>
        {/* RF key + battery % */}
        <div style={{
          display:        'flex',
          justifyContent: 'space-between',
          alignItems:     'center',
          marginBottom:    8,
        }}>
          <span style={{
            fontSize:      15,
            fontWeight:    800,
            color:         '#00D4FF',
            fontFamily:   'ui-monospace, monospace',
            letterSpacing: '0.05em',
          }}>
            {card.rfKey}
          </span>
          <span style={{
            fontSize:    15,
            fontWeight:  800,
            color:       battClr,
            fontFamily: 'ui-monospace, monospace',
          }}>
            {battery !== null ? `${battery}%` : '---'}
          </span>
        </div>

        {/* Concentric rings with name centered */}
        <div style={{ position: 'relative', width: RING_SIZE, height: RING_SIZE, margin: '0 auto' }}>
          <svg
            width={RING_SIZE}
            height={RING_SIZE}
            viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
            style={{ position: 'absolute', inset: 0 }}
          >
            {/* Dim track rings */}
            <circle cx={RING_CX} cy={RING_CY} r={BATT_R} fill="none" stroke="rgba(255,255,255,0.07)" strokeWidth={5} />
            <circle cx={RING_CX} cy={RING_CY} r={RSQI_R} fill="none" stroke="rgba(255,255,255,0.07)" strokeWidth={4} />

            {/* Battery ring */}
            {!offline && battery !== null && (
              <circle
                cx={RING_CX} cy={RING_CY} r={BATT_R}
                fill="none"
                stroke={battClr}
                strokeWidth={5}
                strokeLinecap="round"
                strokeDasharray={BATT_C}
                strokeDashoffset={battOffset}
                transform={`rotate(-90 ${RING_CX} ${RING_CY})`}
                style={{ transition: 'stroke-dashoffset 0.8s ease, stroke 0.6s ease' }}
              />
            )}

            {/* RSQI ring — hidden when offline OR muted (signal reads zero). */}
            {!offline && !muted && signal !== null && (
              <circle
                cx={RING_CX} cy={RING_CY} r={RSQI_R}
                fill="none"
                stroke="#00D4FF"
                strokeWidth={4}
                strokeLinecap="round"
                strokeDasharray={RSQI_C}
                strokeDashoffset={rsqiOffset}
                transform={`rotate(-90 ${RING_CX} ${RING_CY})`}
                style={{ transition: 'stroke-dashoffset 0.4s ease' }}
              />
            )}
          </svg>

          {/* Name / status centered inside rings */}
          <div style={{
            position:       'absolute',
            inset:           0,
            display:        'flex',
            flexDirection:  'column',
            alignItems:     'center',
            justifyContent: 'center',
            padding:        '0 24px',
            pointerEvents:  'none',
          }}>
            <>
              <div style={{
                fontSize:      20,
                fontWeight:    800,
                color:          offline ? 'rgba(255,255,255,0.25)' : muted ? '#EF4444' : '#ffffff',
                textAlign:     'center',
                letterSpacing: '-0.3px',
                lineHeight:     1.15,
                textShadow:    !offline && muted
                  ? '0 0 14px rgba(239,68,68,0.9)'
                  : !offline
                  ? '0 2px 10px rgba(0,0,0,0.9)'
                  : 'none',
                overflow:      'hidden',
                textOverflow:  'ellipsis',
                whiteSpace:    'nowrap',
                maxWidth:       px(156),
              }}>
                {displayName}
              </div>

              {!offline && isMismatch && (
                <span style={{
                  fontSize:      9,
                  color:         '#F59E0B',
                  marginTop:     4,
                  fontWeight:    700,
                  letterSpacing: '0.06em',
                  textTransform: 'uppercase',
                }}>
                  MISMATCH
                </span>
              )}

              {!offline && !muted && signal !== null && (
                <div style={{
                  fontSize:   12,
                  color:      'rgba(0,212,255,0.65)',
                  fontFamily: 'ui-monospace, monospace',
                  marginTop:   5,
                  fontWeight:  600,
                }}>
                  {signal}%
                </div>
              )}
            </>
          </div>
        </div>

        {/* RSQI 60-second sparkline — blank when offline/muted (data is zeroed). */}
        <div style={{ marginTop: 8, padding: '0 2px' }}>
          <Sparkline history={(offline || muted) ? [] : signalHistory} width={px(207)} height={36} />
        </div>

      </div>

      {/* ── PHOTO SECTION (fills remaining height) ── */}
      <div style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>
        {/* Singer photos — stacked for crossfade slideshow */}
        {photos.map((src, i) => (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={src}
            src={src}
            alt={displayName}
            loading="eager"
            style={{
              position:       'absolute',
              inset:           0,
              width:          '100%',
              height:         '100%',
              objectFit:      'cover',
              objectPosition: 'center top',
              transform:       `scale(${photoScale})`,
              transformOrigin: 'center top',
              opacity:         i === photoIdx ? 1 : 0,
              transition:     'opacity 2.5s ease-in-out',
              filter:          isSilhouette ? 'blur(3px) brightness(0.55)' : undefined,
            }}
            onError={(e) => {
              const el = e.target as HTMLImageElement;
              if (!el.src.endsWith(SILHOUETTE)) el.src = SILHOUETTE;
              else el.style.display = 'none';
            }}
          />
        ))}

        {/* Top fade — blends into header */}
        <div style={{
          position:      'absolute',
          top:            0, left: 0, right: 0,
          height:         140,
          background:    'linear-gradient(to bottom, rgba(0,0,0,0.9) 0%, transparent 100%)',
          pointerEvents: 'none',
        }} />

        {/* Song leader assignments — overlaid at top of photo */}
        {matchedSongs.length > 0 && (
          <div style={{
            position:       'absolute',
            top:             8,
            left:            0,
            right:           0,
            display:        'flex',
            flexDirection:  'column',
            alignItems:     'center',
            gap:             2,
            pointerEvents:  'none',
          }}>
            {matchedSongs.map((sa, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'center' }}>
                <span style={{ color: '#00D4FF', fontSize: 10, fontWeight: 700, flexShrink: 0 }}>♪</span>
                <span style={{ color: 'rgba(255,255,255,0.85)', fontSize: 10, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 130 }}>{sa.song}</span>
                <span style={{ color: 'rgba(255,255,255,0.45)', fontSize: 9, fontWeight: 600, flexShrink: 0 }}>· {sa.role}</span>
              </div>
            ))}
          </div>
        )}

        {/* Bottom block — solid floor covers the cropped legs, then fades upward */}
        <div style={{
          position:      'absolute',
          bottom:         0, left: 0, right: 0,
          height:         260,
          background:    'linear-gradient(to top, rgba(0,0,0,1) 0%, rgba(0,0,0,1) 30%, rgba(0,0,0,0.8) 55%, rgba(0,0,0,0.2) 80%, transparent 100%)',
          pointerEvents: 'none',
        }} />

        {/* AF aura — golden spotlight that expands with audio floor level */}
        {auraOpacity > 0 && (
          <div style={{
            position:      'absolute',
            inset:          0,
            background:    `radial-gradient(ellipse ${auraSize}px ${auraSize * 1.3}px at 50% 35%, rgba(255,220,80,${auraOpacity.toFixed(2)}) 0%, transparent 65%)`,
            pointerEvents: 'none',
            transition:    'all 120ms ease-out',
          }} />
        )}

        {/* Status badge — priority: MUTE DISABLED > MUTED > LIVE */}
        {muteLabel !== null && (
          <div style={{
            position:       'absolute',
            bottom:          130,
            left:            0, right: 0,
            display:        'flex',
            justifyContent: 'center',
            pointerEvents:  'none',
          }}>
            {muteLabel === 'MUTE DISABLED' ? (
              <span style={{
                fontSize:      26,
                fontWeight:    900,
                letterSpacing: '0.08em',
                color:         '#F59E0B',
                textShadow:   '0 0 14px rgba(245,158,11,0.7)',
                textTransform: 'uppercase',
              }}>
                MUTE DISABLED
              </span>
            ) : muteLabel === 'MUTED' ? (
              <span style={{
                fontSize:      48,
                fontWeight:    900,
                letterSpacing: '0.06em',
                color:         '#EF4444',
                textShadow:   '0 0 20px rgba(239,68,68,0.9), 0 0 50px rgba(239,68,68,0.4)',
                textTransform: 'uppercase',
              }}>
                MUTED
              </span>
            ) : (
              <span style={{
                fontSize:      48,
                fontWeight:    900,
                letterSpacing: '0.06em',
                color:         '#10B981',
                textShadow:   '0 0 20px rgba(16,185,129,0.65)',
                textTransform: 'uppercase',
              }}>
                LIVE
              </span>
            )}
          </div>
        )}

        {/* Offline indicator — raised above the frequency line so they don't overlap. */}
        {offline && (
          <div style={{
            position:       'absolute',
            bottom:          44,
            left:            0,
            right:           0,
            display:        'flex',
            flexDirection:  'column',
            alignItems:     'center',
            pointerEvents:  'none',
          }}>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.45)" strokeWidth="1.5" strokeLinecap="round">
              <path d="M18.36 6.64a9 9 0 1 1-12.73 0M12 2v10M12 2l-3 3m3-3l3 3" />
            </svg>
            <span style={{
              fontSize:      11,
              fontWeight:    800,
              color:         'rgba(255,255,255,0.45)',
              letterSpacing: '0.14em',
              marginTop:     5,
              textTransform: 'uppercase',
            }}>
              NO LINK
            </span>
          </div>
        )}

        {/* Frequency — bottom-right of photo, subtle mic-setup reference */}
        {formatFrequency(frequency) && (
          <div style={{
            position:      'absolute',
            bottom:         12,
            right:          10,
            pointerEvents: 'none',
          }}>
            <span style={{
              fontSize:      9,
              fontWeight:    600,
              color:         'rgba(255, 255, 255, 0.2)',
              fontFamily:    'ui-monospace, monospace',
              letterSpacing: '0.05em',
            }}>
              {formatFrequency(frequency)}
            </span>
          </div>
        )}
      </div>

      {/* ── FOOTER DATA SECTION ── */}
      <div style={{
        flexShrink: 0,
        padding:   '12px 14px 16px',
        background: 'rgba(0,0,0,0.35)',
      }}>
        {/* PCO position label */}
        <div style={{
          fontSize:      16,
          fontWeight:    700,
          color:         'rgba(255,255,255,0.65)',
          textAlign:     'center',
          letterSpacing: '0.04em',
          marginBottom:   8,
          overflow:      'hidden',
          textOverflow:  'ellipsis',
          whiteSpace:    'nowrap',
          textTransform: 'uppercase',
        }}>
          {card.position || card.name || '—'}
        </div>

        {/* Minutes remaining — always same height, placeholder when unavailable */}
        <div style={{
          textAlign:     'center',
          fontSize:       30,
          fontWeight:     800,
          fontFamily:    'ui-monospace, monospace',
          letterSpacing: '-0.5px',
          marginBottom:   10,
          color:          lifetime !== null && !offline ? battClr : 'rgba(255,255,255,0.12)',
          textShadow:    lifetime !== null && !offline ? `0 0 14px ${battClr}55` : 'none',
          transition:    'color 0.5s ease',
        }}>
          {lifetime !== null && !offline ? (
            <>
              {lifetime}
              <span style={{ fontSize: 13, opacity: 0.65, marginLeft: 4 }}>min</span>
            </>
          ) : (
            <svg
              width="28" height="28" viewBox="0 0 24 24"
              fill="none" stroke="rgba(255,255,255,0.15)" strokeWidth="1.5"
              style={{ display: 'inline-block', verticalAlign: 'middle' }}
            >
              <path d="M18.36 6.64a9 9 0 1 1-12.73 0M12 2v10" strokeLinecap="round" />
            </svg>
          )}
        </div>

        {/* Antenna indicators */}
        {!offline && (
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
            {(['A', 'B'] as const).map(ant => (
              <div
                key={ant}
                style={{
                  width:          46,
                  height:         30,
                  borderRadius:    7,
                  display:        'flex',
                  alignItems:     'center',
                  justifyContent: 'center',
                  background:      card.activeAntenna === ant
                    ? 'rgba(255,255,255,0.88)'
                    : 'rgba(255,255,255,0.06)',
                  border:         `1px solid ${card.activeAntenna === ant
                    ? 'rgba(255,255,255,0.88)'
                    : 'rgba(255,255,255,0.12)'}`,
                  transition:     'all 0.3s ease',
                }}
              >
                <span style={{
                  fontSize:  14,
                  fontWeight: 900,
                  color:      card.activeAntenna === ant ? '#000' : 'rgba(255,255,255,0.22)',
                }}>
                  {ant}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

// ─── Main client component ─────────────────────────────────────────────────────

export function MonitorDisplayClient({
  initialCards, ipChannelToRf, bgImage, photoMap, songAssignments,
  monitorKey, monitorConfig, peopleConfig, rightPanel,
}: Props) {
  const [cards,        setCards]        = useState<CardState[]>(initialCards);
  const [songs,        setSongs]        = useState<SongAssignment[]>(songAssignments);
  const [afByRf,       setAfByRf]       = useState<Record<string, number>>({});
  const [lifetimeByRf, setLifetimeByRf] = useState<Record<string, number | null>>({});
  const [sparklines,   setSparklines]   = useState<Record<string, number[]>>({});
  const [rxMuteByRf,     setRxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [txMuteByRf,     setTxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [muteConfigByRf, setMuteConfigByRf] = useState<Record<string, MuteConfig>>({});

  // Live-editable UI config. Seeded from server props (the page is force-dynamic,
  // so a fresh navigation always remounts with current values); thereafter the
  // socket `config:update` listener below is the live-update path.
  const [mcfg,      setMcfg]      = useState<MonitorUiConfig>(monitorConfig);
  const [peopleCfg, setPeopleCfg] = useState<PeopleUiConfig>(peopleConfig);

  const sizes = useMemo(() => computeSizes(mcfg.cardWidthPx), [mcfg.cardWidthPx]);

  const containerRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const ipMapRef = useRef(ipChannelToRf);

  useEffect(() => { ipMapRef.current = ipChannelToRf; }, [ipChannelToRf]);

  useLayoutEffect(() => {
    const update = () => {
      if (!containerRef.current) return;
      const { offsetWidth: w, offsetHeight: h } = containerRef.current;
      setScale(Math.min(w / CANVAS_W, h / CANVAS_H));
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });

      socket.on('pco:sync', (payload: { songAssignments?: SongAssignment[] }) => {
        if (Array.isArray(payload?.songAssignments)) {
          setSongs(payload.songAssignments);
        }
      });

      // Live config edits from the /config page — update this monitor instantly.
      socket.on('config:update', (cfg: UiConfig) => {
        if (cfg?.[monitorKey]) setMcfg(cfg[monitorKey]);
        if (cfg?.people)       setPeopleCfg(cfg.people);
      });

      socket.on('ssc:update', (u: SscUpdate) => {
        const rfKey = ipMapRef.current[`${u.receiverIp}:${u.channel}`];
        if (!rfKey) return;

        setCards(prev => prev.map(c =>
          c.rfKey === rfKey ? {
            ...c,
            battery:       u.battery,
            mute:          u.mute,
            signal:        u.signal,
            txConnected:   u.txConnected,
            hardwareName:  u.txName ?? c.hardwareName,
            activeAntenna: u.activeAntenna,
            frequency:     u.frequency != null ? u.frequency : c.frequency,
          } : c,
        ));

        if (u.af != null)
          setAfByRf(prev => ({ ...prev, [rfKey]: u.af! }));
        if (u.batteryLifetime != null)
          setLifetimeByRf(prev => ({ ...prev, [rfKey]: u.batteryLifetime! }));
        if (u.rxMute !== undefined)
          setRxMuteByRf(prev => ({ ...prev, [rfKey]: u.rxMute! }));
        if (u.txMute !== undefined)
          setTxMuteByRf(prev => ({ ...prev, [rfKey]: u.txMute! }));
        if (u.muteConfig !== undefined)
          setMuteConfigByRf(prev => ({ ...prev, [rfKey]: u.muteConfig! }));
        if (u.signal !== null)
          setSparklines(prev => ({
            ...prev,
            [rfKey]: [...(prev[rfKey] ?? []), u.signal!].slice(-SPARKLINE_MAX),
          }));
      });

      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, [monitorKey]);

  // Periodic PCO-data refresh (every 30s) — reads the local data-pool.json via a
  // server action (NO external API call) so names / positions / mic assignments /
  // hardware names / song assignments update without a manual browser refresh.
  // Live hardware fields (battery/signal/mute/etc.) are left untouched here —
  // those keep flowing over the socket.
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      try {
        const data = await loadDisplayDataAction();
        if (!alive) return;
        setSongs(data.songAssignments);
        setCards(prev => prev.map(c => {
          const a = data.assignments[c.rfKey];
          if (!a) return c;
          return {
            ...c,
            name:     a.name,
            position: a.position,
            nickname: a.nickname,
            // Only adopt the pooled hardware name when the receiver hasn't
            // reported its own live txName yet (don't override live hardware).
            hardwareName: c.hardwareName || a.hardwareName,
          };
        }));
      } catch { /* ignore — try again next tick */ }
    };
    const id = setInterval(refresh, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  return (
    <>
      <style>{`
        @keyframes mutePulse {
          0%, 100% {
            box-shadow: 0 0 18px 5px rgba(239,68,68,0.55),
                        inset 0 0 30px rgba(239,68,68,0.08);
          }
          50% {
            box-shadow: 0 0 48px 14px rgba(239,68,68,0.88),
                        inset 0 0 60px rgba(239,68,68,0.18);
          }
        }
      `}</style>

      <div
        ref={containerRef}
        style={{ position: 'fixed', inset: 0, overflow: 'hidden', background: 'black' }}
      >
        <div style={{
          position:        'absolute',
          top:              0, left: 0,
          width:            CANVAS_W,
          height:           CANVAS_H,
          transform:       `scale(${scale})`,
          transformOrigin: 'top left',
          backgroundColor: '#050505',
          overflow:        'hidden',
        }}>
          {/* Background image layer — scale/offset editable on the /config page.
              At bgScale 1 / offset 0 this is identical to a centered `cover` fill. */}
          <div style={{
            position:           'absolute',
            inset:               0,
            backgroundImage:    `url('${bgImage}')`,
            backgroundSize:     'cover',
            backgroundPosition: 'center',
            transform:          `translate(${mcfg.bgOffsetXPct}%, ${mcfg.bgOffsetYPct}%) scale(${mcfg.bgScale})`,
            transformOrigin:    'center',
            pointerEvents:       'none',
            zIndex:              0,
          }} />

          {/* Moody dark overlay — pops the card data against the branded background */}
          <div style={{
            position:      'absolute',
            inset:          0,
            background:    'linear-gradient(to bottom, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.40) 50%, rgba(0,0,0,0.95) 100%)',
            pointerEvents: 'none',
            zIndex:         0,
          }} />

          {(() => {
            const offsets = computeCardOffsets(cards.length, sizes.CARD_STRIDE);
            return cards.map((card, index) => (
              <HUDMonitorCard
                key={card.rfKey}
                card={card}
                xIndex={index}
                xPos={offsets[index] ?? 0}
                sizes={sizes}
                photoScale={peopleCfg.photoScale}
                af={afByRf[card.rfKey] ?? 0}
                lifetime={lifetimeByRf[card.rfKey] ?? null}
                signalHistory={sparklines[card.rfKey] ?? []}
                rxMute={rxMuteByRf[card.rfKey] ?? null}
                txMute={txMuteByRf[card.rfKey] ?? null}
                muteConfig={muteConfigByRf[card.rfKey] ?? null}
                frequency={card.frequency}
                photoMap={photoMap}
                songAssignments={songs}
              />
            ));
          })()}

          {/* Right-side info panel — fills the space to the right of the last
              card and auto-hides if there's not enough room. */}
          {rightPanel && (() => {
            const lastCardRight = cards.length > 0
              ? cards.length * sizes.CARD_STRIDE - CARD_GAP
              : 0;
            const panelLeft  = lastCardRight + RIGHT_PANEL_GAP;
            const panelWidth = CANVAS_W - panelLeft - RIGHT_PANEL_GAP;
            if (panelWidth < RIGHT_PANEL_MIN_WIDTH) return null;
            return (
              <div style={{
                position: 'absolute',
                left:      panelLeft,
                bottom:    0,
                width:     panelWidth,
                height:    sizes.CARD_H,
                zIndex:    2,
              }}>
                {rightPanel}
              </div>
            );
          })()}
        </div>
      </div>
    </>
  );
}
