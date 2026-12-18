'use client';

import { useState, useEffect, useRef, useLayoutEffect, useMemo, memo } from 'react';
import type { CardState } from '@/app/micboard/MicboardClient';
import type { SongAssignment } from '@/lib/pco';
import { nameForms, songLeadersOf } from '@/lib/songLeaders';
import { loadDisplayDataAction, loadAcousticPairingAction } from '@/app/actions/displays';
import { applyAcousticSwap, confirmAcousticRf, liveWho } from '@/app/mic-check/acousticSwap';
import {
  MONITOR_DESIGN_WIDTH,
  type MonitorUiConfig,
  type PeopleUiConfig,
  type UiConfig,
} from '@/config/uiDefaults';

function leaderMatchesCard(leader: string, cardName: string, hwName: string, nickname?: string): boolean {
  const l = leader.trim().toLowerCase();
  if (l.length <= 1) return false;
  // Primary: direct match against receiver hardware name
  if (hwName && hwName.trim().toLowerCase() === l) return true;
  // Secondary: name forms (PCO name, nickname) for cases without a programmed hw name
  const cardForms = new Set([
    ...nameForms(cardName),
    ...(nickname ? nameForms(nickname) : []),
  ]);
  return nameForms(leader).some(f => f.length > 1 && cardForms.has(f));
}

/** Short display form for a co-leader — first name is all a card has room for. */
function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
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
/** Height of the full-width RF header band (live and empty cards share it so rings align). */
const HEADER_H = 38;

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
// between them; the render loop walks the slots and advances by one stride per
// slot (a pair card takes two). As card width shrinks, the row shrinks on the
// *right*, leaving blank canvas there for the optional right info panel.

const SPARKLINE_MAX = 60;
/** Stable empty array — a fresh `[]` per render would defeat the cards' memo. */
const EMPTY_HISTORY: number[] = [];
/** One sample per second → SPARKLINE_MAX samples really is the 60 s the UI claims.
 *  (Sampling every packet made it a ~6 s window and re-rendered the SVG at meter rate.) */
const SPARKLINE_SAMPLE_MS = 1000;
const SILHOUETTE    = '/images/silhouette.png';
/** Radius the AF aura gradient is authored at; level is applied via transform: scale(). */
const AF_AURA_BASE  = 180;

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
  /** EVERY mic's card, keyed by rfKey — which ones this monitor shows, and in
   *  what order, comes from `boardSlots` (a card can move between monitors). */
  initialCards: CardState[];
  /** Both monitors' slot orders; together they are one continuous board. */
  boardSlots: { monitor1: string[]; monitor2: string[] };
  /** RF key of the vocalist who is also on acoustic (null if none). */
  initialAcousticRf: string | null;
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

/**
 * Setter wrapper for the `rfKey -> value` state maps: returns the *same* object
 * when the value hasn't actually moved. Every SSC frame used to allocate a fresh
 * object for each of six maps, so an unchanged battery reading still forced a
 * full re-render of the canvas.
 */
function setIfChanged<T>(
  set: React.Dispatch<React.SetStateAction<Record<string, T>>>,
  rfKey: string,
  value: NoInfer<T>,
): void {
  set(prev => (prev[rfKey] === value ? prev : { ...prev, [rfKey]: value }));
}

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

// ─── AF aura ───────────────────────────────────────────────────────────────────

/**
 * Golden spotlight that swells with the channel's audio level.
 *
 * Isolated into its own memo'd component (and its own composited layer) for two
 * reasons: AF is the fastest-moving value on the card, so re-rendering the whole
 * card for it was wasted work; and the gradient is authored once at a fixed size
 * and driven by `opacity` + `transform` only, which the compositor can animate
 * without repainting. The old version rebuilt the radial-gradient string on every
 * AF tick under `transition: all`, forcing a full-card repaint each time.
 */
const AfAura = memo(function AfAura({ af, silent }: { af: number; silent: boolean }) {
  const opacity = silent ? 0 : 0.04 + (af / 100) * 0.38;
  const scale   = 1 + af * 0.01; // 180px → 360px at full AF, matching the original
  return (
    <div style={{
      position:        'absolute',
      inset:            0,
      background:      `radial-gradient(ellipse ${AF_AURA_BASE}px ${AF_AURA_BASE * 1.3}px at 50% 35%, rgba(255,220,80,1) 0%, transparent 65%)`,
      opacity,
      transform:       `scale(${scale.toFixed(3)})`,
      transformOrigin: '50% 35%',
      transition:      'opacity 120ms linear, transform 120ms linear',
      // Held layers cost GPU memory, which is scarce on the Pi driving these
      // screens. A silent (muted/offline) card's aura never moves, so release
      // its layer — exactly the case where several cards are muted at once.
      willChange:       silent ? undefined : 'opacity, transform',
      pointerEvents:   'none',
    }} />
  );
});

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
  /** Use the SINGING_* shot from this person's folder — set on the vocal mic of
   *  someone who is also on an instrument, so the two cards don't show the same
   *  picture side by side. */
  preferSingingPhoto?: boolean;
}

// The slot a relocated mic left behind (the acoustic player's vocal mic moves to
// the card beside ACOUSTIC on the other monitor). Same footprint and corner
// radius as a real card so nothing on the row shifts, but drawn as a dashed
// outline with no photo, rings or status — obviously empty, and quiet enough not
// to pull the eye. The dashed circle sits exactly where its neighbours' rings
// are, so the row still reads as one line.
const EmptyMonitorCard = memo(function EmptyMonitorCard({
  movedTo, xPos, sizes,
}: { rfKey: string; movedTo: string; xPos: number; sizes: CardSizes }) {
  const { px, CARD_W, CARD_H, RING_SIZE } = sizes;
  const faint = 'rgba(255,255,255,0.20)';
  return (
    <div style={{
      position:     'absolute',
      left:          xPos,
      bottom:        0,
      width:         CARD_W,
      height:        CARD_H,
      borderRadius:  16,
      overflow:     'hidden',
      background:   'rgba(255,255,255,0.02)',
      border:       '1px dashed rgba(255,255,255,0.16)',
      contain:      'layout paint style',
      zIndex:        2,
    }}>
      {/* Same header band as a live card, but empty and barely there — the RF
          key isn't repeated here because that mic now lives on the acoustic
          pair card. Same height keeps the dashed ring aligned with neighbours. */}
      <div style={{
        height:       HEADER_H,
        background:   'rgba(0,212,255,0.04)',
        borderBottom: '1px dashed rgba(0,212,255,0.18)',
      }} />
      <div style={{ padding: `8px ${px(14)}px 10px` }}>
        {/* Dashed ring in place of the battery/signal rings. */}
        <div style={{
          position:      'relative',
          width:          RING_SIZE,
          height:         RING_SIZE,
          margin:        '0 auto',
          borderRadius:  '50%',
          border:        `1px dashed rgba(255,255,255,0.16)`,
          display:       'flex',
          alignItems:    'center',
          justifyContent: 'center',
        }}>
          <div style={{ width: px(64), height: 2, borderRadius: 2, background: 'rgba(255,255,255,0.18)' }} />
        </div>

        <div style={{
          marginTop:      px(20),
          textAlign:     'center',
          fontSize:       13,
          fontWeight:     700,
          color:          faint,
          fontFamily:    'ui-monospace, monospace',
          letterSpacing: '0.08em',
        }}>
          {`\u2192 ${movedTo}`}
        </div>
      </div>
    </div>
  );
});

// ─── Card building blocks ──────────────────────────────────────────────────────
//
// The card is assembled from named pieces (top readings, photo, song credits,
// photo overlays, footer) rather than one long block — they were split out while
// trying a combined card for the acoustic player's two mics, and they keep this
// file readable whether or not that idea comes back.

/** Stable fallback list — a fresh array per render would defeat PhotoStack's memo. */
const SILHOUETTE_PHOTOS = [SILHOUETTE];

/**
 * A "singing" photo: a shot of the person on the mic rather than at their
 * instrument. Dropped into the same person folder as the rest, named
 * SINGING_<name> (SINGER_<name> works too).
 */
const SINGING_PHOTO_RE = /^sing(ing|er)[_\-. ]/i;

function isSingingPhoto(url: string): boolean {
  const file = decodeURIComponent(url.split('/').pop() ?? '');
  return SINGING_PHOTO_RE.test(file);
}

/**
 * Photo list for a card: direct → lowercase → canonical folder match, tried
 * against each candidate name in turn.
 *
 * The receiver's programmed name can't be the only candidate. /rx{ch}/name is
 * capped at 8 characters by the SSC spec, so a 9-char nickname like "BRENDON S"
 * is programmed as "BRENDON" — which matches no folder, and the card fell back
 * to the silhouette even though public/images/Brendon_S was sitting right
 * there. The PCO nickname still carries the full "BRENDON S", so it's tried
 * next, then the PCO name ("Brendon Sapp" → "Brendon_S"). This is the same
 * ladder lookupPhoto already walks on the mic board and the stage plot.
 *
 * SINGING_* shots are held back from the normal rotation and used only by the
 * card that asks for them — the vocal mic of someone who also plays. Their other
 * card (the instrument channel) keeps cycling the rest as usual.
 */
function resolvePhotos(
  photoMap: Record<string, string[]>,
  preferSinging: boolean | undefined,
  ...candidates: (string | null | undefined)[]
): string[] {
  function tryKey(k: string): string[] | null {
    return photoMap[k]
      ?? photoMap[k.toLowerCase()]
      ?? photoMap[k.toLowerCase().replace(/_/g, ' ')]
      ?? null;
  }

  let all: string[] | null = null;
  for (const c of candidates) {
    if (!c) continue;
    all = tryKey(c);
    if (all) break;
    // For a full name like "Brendon Sapp", also try "Brendon_S" then "Brendon".
    if (c.includes(' ')) {
      const parts = c.trim().split(/\s+/);
      all = tryKey(`${parts[0]}_${parts.at(-1)![0]!.toUpperCase()}`) ?? tryKey(parts[0]!);
      if (all) break;
    }
  }
  if (!all || all.length === 0) return SILHOUETTE_PHOTOS;

  if (preferSinging) {
    const singing = all.filter(isSingingPhoto);
    if (singing.length > 0) return singing;
  }
  const rest = all.filter(u => !isSingingPhoto(u));
  return rest.length > 0 ? rest : all;
}

/** One song this card's person leads, as the card shows it. */
interface CardSongCredit {
  song: string;
  /** This person's own role on the song ("Lead", "Solo", "Duet"). */
  role: string;
  /** The other people leading it with them, first names only. */
  with: string[];
  additionalSeating?: SongAssignment['additionalSeating'];
}

/**
 * Song credits for one card, matched by hardware name / PCO name / nickname.
 *
 * A song can name several leaders (a duet), so every one of them is checked
 * against the card — and the role shown is the matched person's own, not the
 * song's first leader's.
 */
function matchSongs(card: CardState, songAssignments: SongAssignment[]): CardSongCredit[] {
  const credits: CardSongCredit[] = [];
  for (const sa of songAssignments) {
    const leaders = songLeadersOf(sa);
    const mine = leaders.find(l => leaderMatchesCard(l.name, card.name, card.hardwareName, card.nickname));
    if (!mine) continue;
    credits.push({
      song: sa.song,
      role: mine.role,
      with: leaders.filter(l => l !== mine).map(l => firstName(l.name)),
      additionalSeating: sa.additionalSeating,
    });
  }
  return credits;
}

/** Crossfading photo slideshow, filling its (relative) parent. */
const PhotoStack = memo(function PhotoStack({
  photos, alt, photoScale, phase,
}: { photos: string[]; alt: string; photoScale: number; phase: number }) {
  const isSilhouette = photos[0] === SILHOUETTE;
  const [photoIdx, setPhotoIdx] = useState(0);
  useEffect(() => {
    if (photos.length <= 1) return;
    const timer = setInterval(
      () => setPhotoIdx(i => (i + 1) % photos.length),
      25000 + phase * 700,
    );
    return () => clearInterval(timer);
  // photos.length is stable per card; phase never changes
  }, [photos.length, phase]);

  return (
    <>
      {photos.map((src, i) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={src}
          src={src}
          alt={alt}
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
            willChange:      photos.length > 1 ? 'opacity' : undefined,
            filter:          isSilhouette ? 'blur(3px) brightness(0.55)' : undefined,
          }}
          onError={(e) => {
            const el = e.target as HTMLImageElement;
            if (!el.src.endsWith(SILHOUETTE)) el.src = SILHOUETTE;
            else el.style.display = 'none';
          }}
        />
      ))}
    </>
  );
});

/** RF key + battery %, the concentric battery/RSQI rings, and the RSQI sparkline. */
const CardTopSection = memo(function CardTopSection({
  card, sizes, offline, muted, battery, signal, battClr, displayName, signalHistory,
}: {
  card: CardState; sizes: CardSizes; offline: boolean; muted: boolean;
  battery: number | null; signal: number | null; battClr: string;
  displayName: string; signalHistory: number[];
}) {
  const { px, RING_SIZE, RING_CX, RING_CY, BATT_R, RSQI_R, BATT_C, RSQI_C } = sizes;
  const battOffset = battery !== null ? BATT_C * (1 - battery / 100) : BATT_C;
  const rsqiOffset = signal  !== null ? RSQI_C * (1 - signal  / 100) : RSQI_C;

  return (
    <>
      {/* Full-width header band: RF key centered (mics are no longer renamed per
          vocalist, so this is how singers find their mic), battery % tucked
          in at the right edge. */}
      <div style={{
        position:       'relative',
        height:          HEADER_H,
        display:        'flex',
        alignItems:     'center',
        justifyContent: 'center',
        background:     'rgba(0,212,255,0.18)',
        borderBottom:   '1.5px solid rgba(0,212,255,0.75)',
        boxShadow:      '0 2px 12px rgba(0,212,255,0.22)',
      }}>
        <span style={{
          fontSize:      26,
          lineHeight:    1,
          fontWeight:    900,
          color:         '#E6FAFF',
          fontFamily:   'ui-monospace, monospace',
          letterSpacing: '0.04em',
          textShadow:    '0 0 8px rgba(0,212,255,0.55)',
        }}>
          {card.rfKey}
        </span>
        <span style={{
          position:    'absolute',
          right:        px(10),
          fontSize:     13,
          fontWeight:   800,
          color:        battClr,
          fontFamily:  'ui-monospace, monospace',
        }}>
          {battery !== null ? `${battery}%` : '---'}
        </span>
      </div>

    <div style={{ padding: `8px ${px(14)}px 10px`, minWidth: 0 }}>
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
    </>
  );
});

/** Song leader credits — overlaid at the top of the photo. */
const SongCredits = memo(function SongCredits({ songs }: { songs: CardSongCredit[] }) {
  if (songs.length === 0) return null;
  return (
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
      {songs.map((sa, i) => (
        <div key={i} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'center' }}>
            <span style={{ color: '#00D4FF', fontSize: 10, fontWeight: 700, flexShrink: 0 }}>♪</span>
            <span style={{ color: 'rgba(255,255,255,0.85)', fontSize: 10, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 130 }}>{sa.song}</span>
            {sa.role && (
              <span style={{ color: 'rgba(255,255,255,0.45)', fontSize: 9, fontWeight: 600, flexShrink: 0 }}>· {sa.role}</span>
            )}
          </div>
          {/* Who they're singing it with — a duet names both people. */}
          {sa.with.length > 0 && (
            <div style={{ color: 'rgba(0,212,255,0.65)', fontSize: 9, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 130 }}>
              w/ {sa.with.join(', ')}
            </div>
          )}
          {/* Additional Seating's leader for the same song. */}
          {sa.additionalSeating && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 3, justifyContent: 'center' }}>
              <span style={{ color: 'rgba(251,191,36,0.8)', fontSize: 8, fontWeight: 800, letterSpacing: 1, flexShrink: 0 }}>AS</span>
              <span style={{ color: 'rgba(255,255,255,0.55)', fontSize: 9, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 120 }}>{sa.additionalSeating.leader}</span>
            </div>
          )}
        </div>
      ))}
    </div>
  );
});

/** Per-mic layers that sit on top of the photo: AF aura, status badge, no-link,
 *  unconfirmed flag and frequency. Absolutely positioned inside its parent, so a
 *  pair can give each mic its own half of the shared photo. */
const PhotoOverlays = memo(function PhotoOverlays({
  card, af, muted, offline, muteLabel, frequency,
}: {
  card: CardState; af: number; muted: boolean; offline: boolean;
  muteLabel: string | null; frequency: number | null;
}) {
  return (
    <>
      {/* AF aura — golden spotlight that expands with audio floor level */}
      <AfAura af={af} silent={muted || offline} />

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

      {/* Unconfirmed in PCO — bottom-left of the photo, opposite the frequency
          so it never collides with the MUTED/LIVE badge or the song list. */}
      {card.status === 'U' && (
        <div style={{
          position:      'absolute',
          bottom:         10,
          left:           10,
          pointerEvents: 'none',
        }}>
          <span style={{
            display:       'inline-block',
            padding:      '2px 6px',
            borderRadius:   3,
            background:    '#FACC15',
            color:         '#000000',
            fontSize:       9,
            fontWeight:     900,
            letterSpacing: '0.08em',
            textTransform: 'uppercase',
            boxShadow:     '0 0 10px rgba(250,204,21,0.45)',
          }}>
            Unconfirmed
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
    </>
  );
});

/** PCO position, battery runtime and the A/B antenna indicators. */
const CardFooter = memo(function CardFooter({
  card, lifetime, offline, battClr,
}: { card: CardState; lifetime: number | null; offline: boolean; battClr: string }) {
  return (
    <div style={{ padding: '12px 14px 16px', minWidth: 0 }}>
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
  );
});

// Shared chrome used by both the single card and the pair.
const CARD_DATA_BG   = 'rgba(0,0,0,0.35)';
const TOP_FADE       = 'linear-gradient(to bottom, rgba(0,0,0,0.9) 0%, transparent 100%)';
const BOTTOM_BLOCK   = 'linear-gradient(to top, rgba(0,0,0,1) 0%, rgba(0,0,0,1) 30%, rgba(0,0,0,0.8) 55%, rgba(0,0,0,0.2) 80%, transparent 100%)';

const HUDMonitorCard = memo(function HUDMonitorCard({
  card, xIndex, xPos, sizes, photoScale, af, lifetime, signalHistory, rxMute, txMute, muteConfig, frequency, photoMap, songAssignments, preferSingingPhoto,
}: HUDCardProps) {
  const { CARD_W, CARD_H } = sizes;
  const matchedSongs = matchSongs(card, songAssignments);
  const offline    = !card.txConnected;
  const muted      = card.mute === true;
  const muteLabel  = getMuteLabel(offline, rxMute, txMute, muteConfig);
  const battClr    = batteryColor(card.battery);
  const displayName = formatDisplayName(card.hardwareName || card.name || card.rfKey);
  const photos      = resolvePhotos(photoMap, preferSingingPhoto, card.hardwareName, card.nickname, card.name);

  const showMuteHighlight = muted && !offline;

  return (
    <>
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
        border:                showMuteHighlight
          ? '1px solid rgba(239,68,68,0.95)'
          : '1px solid rgba(255,255,255,0.10)',
        // Isolate the card's paint from the rest of the canvas so a re-render
        // here can't invalidate its neighbours or the background.
        contain:              'layout paint style',
        zIndex:                2,
      }}
    >

      {/* ── TOP DATA SECTION ── */}
      <div style={{ flexShrink: 0, background: CARD_DATA_BG }}>
        <CardTopSection
          card={card}
          sizes={sizes}
          offline={offline}
          muted={muted}
          battery={card.battery}
          signal={card.signal}
          battClr={battClr}
          displayName={displayName}
          signalHistory={signalHistory}
        />
      </div>

      {/* ── PHOTO SECTION (fills remaining height) ── */}
      <div style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>
        <PhotoStack photos={photos} alt={displayName} photoScale={photoScale} phase={xIndex} />

        {/* Top fade — blends into header */}
        <div style={{
          position:      'absolute',
          top:            0, left: 0, right: 0,
          height:         140,
          background:     TOP_FADE,
          pointerEvents: 'none',
        }} />

        <SongCredits songs={matchedSongs} />

        {/* Bottom block — solid floor covers the cropped legs, then fades upward */}
        <div style={{
          position:      'absolute',
          bottom:         0, left: 0, right: 0,
          height:         260,
          background:     BOTTOM_BLOCK,
          pointerEvents: 'none',
        }} />

        <PhotoOverlays
          card={card}
          af={af}
          muted={muted}
          offline={offline}
          muteLabel={muteLabel}
          frequency={frequency}
        />
      </div>

      {/* ── FOOTER DATA SECTION ── */}
      <div style={{ flexShrink: 0, background: CARD_DATA_BG }}>
        <CardFooter card={card} lifetime={lifetime} offline={offline} battClr={battClr} />
      </div>

      {/* Muted highlight — a plain red ring drawn over the card's contents. It
          replaces the old pulsing glow, which sat *behind* the card and so
          re-ran this card's 20px backdrop blur on every animation frame; with
          several mics muted at once that alone saturated the GPU and dragged
          every other transition down with it. Nothing here animates: the ring
          paints once when the mute state flips and then costs nothing. */}
      {showMuteHighlight && (
        <div style={{
          position:      'absolute',
          inset:          0,
          border:        '4px solid rgba(239,68,68,0.95)',
          borderRadius:   15,
          pointerEvents: 'none',
        }} />
      )}
    </div>
    </>
  );
});

// ─── Main client component ─────────────────────────────────────────────────────

export function MonitorDisplayClient({
  initialCards, boardSlots, initialAcousticRf, ipChannelToRf, bgImage, photoMap, songAssignments,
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
  // RF key of the vocalist who is also on acoustic; that mic moves next to the
  // ACOUSTIC card (across monitors — see the layout memo below).
  const [rosterAcousticRf, setAcousticRf] = useState<string | null>(initialAcousticRf);

  // Live-editable UI config. Seeded from server props (the page is force-dynamic,
  // so a fresh navigation always remounts with current values); thereafter the
  // socket `config:update` listener below is the live-update path.
  const [mcfg,      setMcfg]      = useState<MonitorUiConfig>(monitorConfig);
  const [peopleCfg, setPeopleCfg] = useState<PeopleUiConfig>(peopleConfig);

  const sizes = useMemo(() => computeSizes(mcfg.cardWidthPx), [mcfg.cardWidthPx]);

  const containerRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const ipMapRef = useRef(ipChannelToRf);
  /** rfKey → epoch ms of the last sparkline sample. */
  const lastSparkMsRef = useRef<Record<string, number>>({});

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

        // Bail out of the state write entirely when the frame carries nothing
        // new for this card — otherwise every meter tick reallocated the whole
        // card array and re-rendered the canvas for no visible change.
        setCards(prev => {
          let dirty = false;
          const next = prev.map(c => {
            if (c.rfKey !== rfKey) return c;
            const hardwareName = u.txName ?? c.hardwareName;
            const frequency    = u.frequency != null ? u.frequency : c.frequency;
            if (
              c.battery       === u.battery       &&
              c.mute          === u.mute          &&
              c.signal        === u.signal        &&
              c.txConnected   === u.txConnected   &&
              c.activeAntenna === u.activeAntenna &&
              c.hardwareName  === hardwareName    &&
              c.frequency     === frequency
            ) return c;
            dirty = true;
            return {
              ...c,
              battery:       u.battery,
              mute:          u.mute,
              signal:        u.signal,
              txConnected:   u.txConnected,
              hardwareName,
              activeAntenna: u.activeAntenna,
              frequency,
            };
          });
          return dirty ? next : prev;
        });

        if (u.af != null)              setIfChanged(setAfByRf,         rfKey, u.af);
        if (u.batteryLifetime != null) setIfChanged(setLifetimeByRf,   rfKey, u.batteryLifetime);
        if (u.rxMute !== undefined)    setIfChanged(setRxMuteByRf,     rfKey, u.rxMute);
        if (u.txMute !== undefined)    setIfChanged(setTxMuteByRf,     rfKey, u.txMute);
        if (u.muteConfig !== undefined)setIfChanged(setMuteConfigByRf, rfKey, u.muteConfig);

        // Sparkline is sampled on a wall clock, not per packet — see SPARKLINE_SAMPLE_MS.
        if (u.signal !== null) {
          const now = Date.now();
          if (now - (lastSparkMsRef.current[rfKey] ?? 0) >= SPARKLINE_SAMPLE_MS) {
            lastSparkMsRef.current[rfKey] = now;
            setSparklines(prev => ({
              ...prev,
              [rfKey]: [...(prev[rfKey] ?? []), u.signal!].slice(-SPARKLINE_MAX),
            }));
          }
        }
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
        setCards(prev => {
          let dirty = false;
          const next = prev.map(c => {
            const vacant = data.vacant.includes(c.rfKey);
            // No assignment (PCO dropped them, or the sheet says NA) → clear the
            // slot. Previously this kept the stale person until a page reload.
            const a = data.assignments[c.rfKey] ?? { name: '', position: '', hardwareName: '' };
            // Only adopt the pooled hardware name when the receiver hasn't
            // reported its own live txName yet (don't override live hardware).
            const hardwareName = c.hardwareName || a.hardwareName;
            if (c.name === a.name && c.position === a.position &&
                c.nickname === a.nickname && c.hardwareName === hardwareName &&
                c.status === a.status && !!c.vacant === vacant) return c;
            dirty = true;
            return { ...c, name: a.name, position: a.position, nickname: a.nickname, hardwareName, status: a.status, vacant };
          });
          return dirty ? next : prev;
        });
        // Layout follows the same 30s tick: if the acoustic player changes (or
        // their mic assignment does), the card moves without a page reload.
        const rf = await loadAcousticPairingAction();
        if (alive) setAcousticRf(rf);
      } catch { /* ignore — try again next tick */ }
    };
    const id = setInterval(refresh, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // This monitor's slice of the board, with the acoustic-adjacency swap applied
  // across BOTH monitors: the acoustic player's vocal mic moves into the slot
  // before ACOUSTIC (on monitor2), and the slot it left (on monitor1) renders as
  // an empty placeholder so nothing else shifts.
  // A sheet-vacated mic ignores the transmitter's programmed name, otherwise a
  // TX still labelled "JEFF" would bring back Jeff's photo and song credits.
  const cardByRf = useMemo(
    () => new Map(cards.map(c => [c.rfKey, c.vacant ? { ...c, hardwareName: '' } : c])),
    [cards],
  );
  // The roster's pick, re-checked against the live receiver names: the card
  // that moves next to ACOUSTIC must be the one showing the acoustic player.
  const acousticRf = useMemo(() => {
    const who: Record<string, string> = {};
    for (const c of cards) who[c.rfKey] = liveWho(c);
    return confirmAcousticRf(rosterAcousticRf, who);
  }, [cards, rosterAcousticRf]);

  const layout = useMemo(() => {
    const nameByRf: Record<string, string> = {};
    for (const c of cards) nameByRf[c.rfKey] = c.name;
    const slots = applyAcousticSwap(
      [...boardSlots.monitor1, ...boardSlots.monitor2],
      acousticRf,
      nameByRf,
    );
    const start = monitorKey === 'monitor1' ? 0 : boardSlots.monitor1.length;
    const count = boardSlots[monitorKey].length;
    return slots.slice(start, start + count);
  }, [cards, boardSlots, acousticRf, monitorKey]);

  return (
    <>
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
            // Walk the slots left to right, one stride each. The acoustic
            // player's vocal mic has already been moved next to ACOUSTIC by the
            // layout memo; the two stay separate cards, told apart by the
            // SINGING_* photo on the vocal one.
            const nodes: React.ReactNode[] = [];
            let x = 0;
            for (let i = 0; i < layout.length; i++) {
              const slot = layout[i]!;

              if (slot.kind === 'placeholder') {
                nodes.push(
                  <EmptyMonitorCard
                    key={`empty:${slot.rfKey}`}
                    rfKey={slot.rfKey}
                    movedTo={slot.movedTo}
                    xPos={x}
                    sizes={sizes}
                  />,
                );
              } else {
                const card = cardByRf.get(slot.rfKey);
                if (card) {
                  nodes.push(
                    <HUDMonitorCard
                      key={card.rfKey}
                      card={card}
                      xIndex={i}
                      xPos={x}
                      sizes={sizes}
                      photoScale={peopleCfg.photoScale}
                      af={afByRf[card.rfKey] ?? 0}
                      lifetime={lifetimeByRf[card.rfKey] ?? null}
                      signalHistory={sparklines[card.rfKey] ?? EMPTY_HISTORY}
                      rxMute={rxMuteByRf[card.rfKey] ?? null}
                      txMute={txMuteByRf[card.rfKey] ?? null}
                      muteConfig={muteConfigByRf[card.rfKey] ?? null}
                      frequency={card.frequency}
                      photoMap={photoMap}
                      songAssignments={songs}
                      preferSingingPhoto={card.rfKey === acousticRf}
                    />,
                  );
                }
              }
              x += sizes.CARD_STRIDE;
            }
            return nodes;
          })()}

          {/* Right-side info panel — fills the space to the right of the last
              card and auto-hides if there's not enough room. */}
          {rightPanel && (() => {
            const lastCardRight = layout.length > 0
              ? layout.length * sizes.CARD_STRIDE - CARD_GAP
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
