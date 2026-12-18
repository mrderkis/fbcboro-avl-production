'use client';

import { useState, useEffect, useRef, useMemo, memo } from 'react';
import type { CardState } from '@/app/micboard/MicboardClient';
import { loadMicBoardDataAction, loadAcousticPairingAction } from '@/app/actions/displays';
import { applyAcousticSwap, confirmAcousticRf, liveWho } from './acousticSwap';

type MuteConfig = 'off' | 'rf_mute' | 'af_mute' | null;

/** 'overlay' = transparent stage display, only muted mics pop up.
 *  'prod'    = persistent producer board, always shows all 16. */
export type MicCheckMode = 'overlay' | 'prod';

interface SscUpdate {
  receiverIp: string;
  channel:    1 | 2;
  mute:       boolean | null;
  battery:    number | null;
  signal:     number | null;
  txName:     string | null;
  txConnected?: boolean;
  rxMute?:    boolean | null;
  txMute?:    boolean | null;
  muteConfig?: MuteConfig;
  activeAntenna?:   'A' | 'B' | null;
  batteryLifetime?: number | null;
  frequency?:       number | null;
}

/** Live RF telemetry for one mic, shown on the pill alongside its status. */
interface MicTelemetry {
  battery:  number | null;
  signal:   number | null;
  antenna:  'A' | 'B' | null;
  lifetime: number | null;
  freq:     number | null;
}

const EMPTY_TELEMETRY: MicTelemetry = {
  battery: null, signal: null, antenna: null, lifetime: null, freq: null,
};

/** Vertical anchor for the producer board on the screen. */
export type MicCheckAlign = 'top' | 'center' | 'bottom';

interface Props {
  initialCards:  CardState[];
  ipChannelToRf: Record<string, string>;
  /** rfKey → full name; used to tell whether the slot next to ACOUSTIC is free. */
  initialNameByRf: Record<string, string>;
  /** RF key of the vocalist who is also on acoustic (null if none). */
  initialAcousticRf: string | null;
  mode:          MicCheckMode;
  /** Producer board vertical placement (default 'center'). */
  align?:        MicCheckAlign;
}

// 16 cards across a 1920-wide screen with a 1px gap: 16x118 + 15x1 = 1903 <= 1920.
// (Producer row is nowrap, so it never breaks regardless.)
const CARD_W = 118;
const CARD_H = 80;
const PROD_GAP = 1;

/** Display a long RF key compactly: ACOUSTIC -> ACO. */
function shortRfKey(rfKey: string): string {
  return rfKey === 'ACOUSTIC' ? 'ACO' : rfKey;
}

/** Mic-type border color: vocals (RF) yellow, choir (MC) orange, acoustic red. */
function micTypeBorder(rfKey: string): string {
  if (rfKey === 'ACOUSTIC') return '#ff5a5a';     // red
  if (/^MC\d+$/i.test(rfKey)) return '#ff9425';   // orange
  if (/^RF\d+$/i.test(rfKey)) return '#ffd21a';   // yellow
  return 'rgba(255,255,255,0.35)';                 // anything else
}

/** rgba glow for the type border, used in the outer ring. */
function micTypeGlow(rfKey: string): string {
  if (rfKey === 'ACOUSTIC') return 'rgba(255,90,90,0.55)';
  if (/^MC\d+$/i.test(rfKey)) return 'rgba(255,148,37,0.55)';
  if (/^RF\d+$/i.test(rfKey)) return 'rgba(255,210,26,0.5)';
  return 'rgba(255,255,255,0.25)';
}

/** 506150000 | 506150 | 506.15 → "506.150". Receivers report Hz; settings may hold MHz. */
function formatMhz(raw: number | null): string {
  if (!raw) return '';
  const mhz = raw > 1_000_000 ? raw / 1_000_000 : raw > 1_000 ? raw / 1_000 : raw;
  return mhz.toFixed(3);
}

/** Minutes remaining → "4h20" / "45m". */
function formatLifetime(mins: number | null): string {
  if (mins === null || mins <= 0) return '';
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}`;
}

/** Battery bar fill — reads on both the green (live) and amber (muted) pills. */
function batteryFill(pct: number | null): string {
  if (pct === null) return 'rgba(255,255,255,0.25)';
  if (pct >= 50) return 'rgba(255,255,255,0.92)';
  if (pct >= 20) return '#ffdf6b';
  return '#ff6b6b';
}

// Mute priority (same hierarchy as the monitors): offline + MUTE DISABLED don't
// count as muted.
function isMicMuted(offline: boolean, rx: boolean | null, tx: boolean | null, config: MuteConfig): boolean {
  if (offline)          return false;
  if (config === 'off') return false;
  if (rx === true)      return true;
  if (tx === true)      return true;
  return false;
}

type MicStatus = 'off' | 'muted' | 'live';

export function MicCheckClient({ initialCards, ipChannelToRf, initialNameByRf, initialAcousticRf, mode, align = 'center' }: Props) {
  const [cards, setCards] = useState<CardState[]>(initialCards);
  const [rxMuteByRf,     setRxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [txMuteByRf,     setTxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [muteConfigByRf, setMuteConfigByRf] = useState<Record<string, MuteConfig>>({});
  // rfKey → 2-letter initials, merged from PCO + the Google Sheet receiver roster.
  const [initialsByRf, setInitialsByRf] = useState<Record<string, string>>({});
  // rfKey → full name, from the same source — tells us whether the slot next to
  // ACOUSTIC is free.
  const [nameByRf, setNameByRf] = useState<Record<string, string>>(initialNameByRf);
  // RF key of the vocalist who is also on acoustic; that mic moves next to ACOUSTIC.
  const [rosterAcousticRf, setAcousticRf] = useState<string | null>(initialAcousticRf);
  // rfKey → live RF telemetry (battery / signal / antenna / lifetime / frequency).
  const [telemetryByRf, setTelemetryByRf] = useState<Record<string, MicTelemetry>>(() => {
    const seed: Record<string, MicTelemetry> = {};
    for (const c of initialCards) {
      // Frequency is known from settings before any receiver reports in.
      if (c.frequency != null) seed[c.rfKey] = { ...EMPTY_TELEMETRY, freq: c.frequency };
    }
    return seed;
  });

  const ipChannelToRfRef = useRef(ipChannelToRf);
  useEffect(() => { ipChannelToRfRef.current = ipChannelToRf; }, [ipChannelToRf]);

  // Transparent background so this can overlay a stage feed (both modes — the
  // producer view is meant to sit on a 1920x1080 output, but stays transparent
  // so it composes over anything behind it).
  useEffect(() => {
    const prevBody = document.body.style.backgroundColor;
    const prevHtml = document.documentElement.style.backgroundColor;
    document.body.style.backgroundColor = 'transparent';
    document.documentElement.style.backgroundColor = 'transparent';
    return () => {
      document.body.style.backgroundColor = prevBody;
      document.documentElement.style.backgroundColor = prevHtml;
    };
  }, []);

  // Hardware state over the socket.
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('ssc:update', (u: SscUpdate) => {
        const rfKey = ipChannelToRfRef.current[`${u.receiverIp}:${u.channel}`];
        if (!rfKey) return;
        // Skip the write when the frame carries nothing new — the receivers push
        // meter data continuously, and reallocating the card array each time
        // re-rendered all 16 pills for no visible change.
        setCards(prev => {
          let dirty = false;
          const next = prev.map(c => {
            if (c.rfKey !== rfKey) return c;
            const mute        = u.mute    !== null ? u.mute    : c.mute;
            const battery     = u.battery !== null ? u.battery : c.battery;
            const signal      = u.signal  !== null ? u.signal  : c.signal;
            const txConnected = u.txConnected !== undefined ? u.txConnected : c.txConnected;
            if (c.mute === mute && c.battery === battery &&
                c.signal === signal && c.txConnected === txConnected) return c;
            dirty = true;
            return { ...c, mute, battery, signal, txConnected };
          });
          return dirty ? next : prev;
        });
        if (u.rxMute     !== undefined) setRxMuteByRf(    prev => (prev[rfKey] === u.rxMute     ? prev : { ...prev, [rfKey]: u.rxMute!     }));
        if (u.txMute     !== undefined) setTxMuteByRf(    prev => (prev[rfKey] === u.txMute     ? prev : { ...prev, [rfKey]: u.txMute!     }));
        if (u.muteConfig !== undefined) setMuteConfigByRf(prev => (prev[rfKey] === u.muteConfig ? prev : { ...prev, [rfKey]: u.muteConfig! }));

        setTelemetryByRf(prev => {
          const cur  = prev[rfKey] ?? EMPTY_TELEMETRY;
          const next: MicTelemetry = {
            battery:  u.battery,
            signal:   u.signal,
            antenna:  u.activeAntenna   !== undefined ? u.activeAntenna   : cur.antenna,
            lifetime: u.batteryLifetime !== undefined ? u.batteryLifetime : cur.lifetime,
            freq:     u.frequency       != null       ? u.frequency       : cur.freq,
          };
          if (cur.battery === next.battery && cur.signal   === next.signal &&
              cur.antenna === next.antenna && cur.lifetime === next.lifetime &&
              cur.freq    === next.freq) return prev;
          return { ...prev, [rfKey]: next };
        });
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  // Assignment refresh: load initials immediately + every 30s (no external API
  // call — the action reads data-pool.json + the cached Google-Sheet roster), so
  // the board fills in scheduled people (incl. MC/acoustic that PCO doesn't
  // assign) and stays current without a manual reload.
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      void loadMicBoardDataAction().then(data => {
        if (!alive) return;
        const map: Record<string, string> = {};
        const names: Record<string, string> = {};
        for (const [rfKey, a] of Object.entries(data)) {
          map[rfKey]   = a.initials;
          names[rfKey] = a.name;
        }
        setInitialsByRf(map);
        setNameByRf(names);
      }).catch(() => {});
      void loadAcousticPairingAction()
        .then(rf => { if (alive) setAcousticRf(rf); })
        .catch(() => {});
    };
    refresh();
    const id = setInterval(refresh, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const statusOf = (c: CardState): MicStatus => {
    if (c.txConnected === false) return 'off';
    return isMicMuted(false, rxMuteByRf[c.rfKey] ?? null, txMuteByRf[c.rfKey] ?? null, muteConfigByRf[c.rfKey] ?? null)
      ? 'muted'
      : 'live';
  };

  // Board layout: canonical order, except a vocalist who is also on acoustic has
  // their mic moved next to the ACOUSTIC card (see applyAcousticSwap). Recomputed
  // whenever the 30s assignment refresh lands, so it follows a mid-service change.
  const cardByRf = useMemo(() => Object.fromEntries(cards.map(c => [c.rfKey, c])), [cards]);
  // Roster pick re-checked against the live receiver names (see confirmAcousticRf).
  const acousticRf = useMemo(() => {
    const who: Record<string, string> = {};
    for (const c of cards) who[c.rfKey] = liveWho(c);
    return confirmAcousticRf(rosterAcousticRf, who);
  }, [cards, rosterAcousticRf]);
  const slots    = useMemo(
    () => applyAcousticSwap(cards.map(c => c.rfKey), acousticRf, nameByRf),
    [cards, acousticRf, nameByRf],
  );

  // Overlay mode: transparent, only muted mics, bottom-centered.
  if (mode === 'overlay') {
    const muted = cards.filter(c => statusOf(c) === 'muted');
    if (muted.length === 0) return null;
    return (
      <div style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', pointerEvents: 'none' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, justifyContent: 'center', padding: '24px 40px 36px' }}>
          {muted.map(c => (
            <MicPill
              key={c.rfKey}
              card={c}
              status="muted"
              initials={initialsByRf[c.rfKey] ?? ''}
              telemetry={telemetryByRf[c.rfKey] ?? EMPTY_TELEMETRY}
            />
          ))}
        </div>
      </div>
    );
  }

  // Producer mode: always show all 16 on ONE row (no wrap), anchored top /
  // center / bottom. No horizontal padding so the full row width is available.
  const vAlign = align === 'top' ? 'flex-start' : align === 'bottom' ? 'flex-end' : 'center';
  return (
    <div style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: vAlign, justifyContent: 'center', pointerEvents: 'none' }}>
      <div style={{ display: 'flex', flexWrap: 'nowrap', gap: PROD_GAP, justifyContent: 'center', paddingTop: 8, paddingBottom: 8 }}>
        {slots.map(slot => {
          if (slot.kind === 'placeholder') {
            return <EmptySlot key={`empty:${slot.rfKey}`} rfKey={slot.rfKey} movedTo={slot.movedTo} />;
          }
          const c = cardByRf[slot.rfKey];
          if (!c) return null;
          return (
            <MicPill
              key={c.rfKey}
              card={c}
              status={statusOf(c)}
              initials={initialsByRf[c.rfKey] ?? ''}
              telemetry={telemetryByRf[c.rfKey] ?? EMPTY_TELEMETRY}
            />
          );
        })}
      </div>
    </div>
  );
}

// One mic pill.
//
// Layout is deliberately unchanged in silhouette — same 118x80 rounded card,
// same type-colored border and status gradient, same big centered initials.
// The RF telemetry is layered into the margins that were already empty: a
// header line (antenna + battery), a hairline battery gauge under it, and a
// footer line (frequency + battery lifetime) over a hairline RF-signal gauge.
// Everything added is low-contrast so the initials stay the thing you read
// first from across the room.

const PILL_PAD = 6;

/** Hairline gauge used for both the battery and the RF meter. */
function MicGauge({ pct, color, height }: { pct: number | null; color: string; height: number }) {
  return (
    <div style={{
      width:        '100%',
      height,
      borderRadius: height,
      background:  'rgba(0,0,0,0.35)',
      overflow:    'hidden',
    }}>
      <div style={{
        width:      `${Math.max(0, Math.min(100, pct ?? 0))}%`,
        height:     '100%',
        background:  color,
        transition: 'width 0.6s ease, background-color 0.6s ease',
      }} />
    </div>
  );
}

const MicPill = memo(function MicPill({
  card, status, initials, telemetry,
}: { card: CardState; status: MicStatus; initials: string; telemetry: MicTelemetry }) {
  // initials come pre-resolved from loadMicBoardDataAction (PCO first+last, or the
  // sheet's explicit MC initials). Empty = genuinely unassigned → show NA. We do
  // NOT derive from card.name here (it can be a stale single-token value).
  const display = initials.trim() || 'NA';
  const offline = status === 'off';

  // off -> greyscale; muted -> yellow gradient; live -> green gradient.
  const bg =
    status === 'off'
      ? 'linear-gradient(160deg, #3a3a3e 0%, #232327 100%)'
      : status === 'muted'
        ? 'linear-gradient(160deg, #d9a521 0%, #8a6310 100%)'
        : 'linear-gradient(160deg, #1faa54 0%, #0c5e2e 100%)';
  // Border = mic TYPE (yellow RF / orange MC / red ACO); status shows via the bg.
  const typeColor = micTypeBorder(card.rfKey);
  const typeGlow = micTypeGlow(card.rfKey);
  const rfColor = status === 'off' ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.85)';
  const initialsColor = status === 'off' ? 'rgba(255,255,255,0.55)' : '#fff';
  const metaColor = status === 'off' ? 'rgba(255,255,255,0.30)' : 'rgba(255,255,255,0.62)';

  const battery  = offline ? null : telemetry.battery;
  const signal   = offline ? null : telemetry.signal;
  const lifetime = offline ? '' : formatLifetime(telemetry.lifetime);
  const freq     = formatMhz(telemetry.freq);

  const metaFont: React.CSSProperties = {
    fontSize:      9,
    fontWeight:    700,
    fontFamily:   'ui-monospace, monospace',
    color:         metaColor,
    letterSpacing: '0.02em',
    textShadow:   '0 1px 2px rgba(0,0,0,0.55)',
    whiteSpace:   'nowrap',
  };

  return (
    <div
      style={{
        position:      'relative',
        width:          CARD_W,
        height:         CARD_H,
        borderRadius:   12,
        background:     bg,
        // Thick type-colored border + a matching outer glow ring so it's easy to
        // read at a glance. The status drop-shadow is layered after the ring.
        border:        `5px solid ${typeColor}`,
        boxShadow:      `0 0 0 1px rgba(0,0,0,0.6), 0 0 14px ${typeGlow}, ${
          status === 'off'
            ? '0 2px 8px rgba(0,0,0,0.45)'
            : `0 2px 14px rgba(0,0,0,0.5), 0 0 18px ${status === 'muted' ? 'rgba(217,165,33,0.4)' : 'rgba(31,170,84,0.35)'}`
        }`,
        boxSizing:      'border-box',
        flexShrink:      0,
        overflow:       'hidden',
      }}
    >
      {/* Initials — the one prominent element, uniform size on every card */}
      <div style={{
        position:      'absolute',
        inset:          0,
        display:       'flex',
        alignItems:    'center',
        justifyContent: 'center',
        fontSize:       30,
        fontWeight:     900,
        color:          initialsColor,
        letterSpacing: '0.5px',
        textShadow:    '0 2px 6px rgba(0,0,0,0.5)',
        pointerEvents: 'none',
      }}>
        {display}
      </div>

      {/* ── Header: RF key · active antenna · battery % ── */}
      <div style={{
        position:      'absolute',
        top:            3,
        left:           PILL_PAD,
        right:          PILL_PAD,
        display:       'flex',
        alignItems:    'baseline',
        justifyContent: 'space-between',
        gap:            3,
        pointerEvents: 'none',
      }}>
        <span style={{
          fontSize:      12,
          fontWeight:    800,
          color:         rfColor,
          letterSpacing: '0.04em',
          fontFamily:   'ui-monospace, monospace',
          textShadow:   '0 1px 3px rgba(0,0,0,0.6)',
        }}>
          {shortRfKey(card.rfKey)}
        </span>

        <span style={{ display: 'flex', alignItems: 'baseline', gap: 4 }}>
          {/* Active diversity antenna. Both letters always render so the pill
              never reflows; the inactive one just fades back. */}
          <span style={{ display: 'flex', gap: 1 }}>
            {(['A', 'B'] as const).map(ant => (
              <span
                key={ant}
                style={{
                  ...metaFont,
                  fontSize: 8,
                  color:     !offline && telemetry.antenna === ant
                    ? 'rgba(255,255,255,0.95)'
                    : 'rgba(255,255,255,0.22)',
                }}
              >
                {ant}
              </span>
            ))}
          </span>
          <span style={{ ...metaFont, fontSize: 10, color: status === 'off' ? metaColor : 'rgba(255,255,255,0.88)' }}>
            {battery !== null ? `${battery}%` : '--'}
          </span>
        </span>
      </div>

      {/* Battery gauge — hairline under the header */}
      <div style={{ position: 'absolute', top: 18, left: PILL_PAD, right: PILL_PAD, pointerEvents: 'none' }}>
        <MicGauge pct={battery} color={batteryFill(battery)} height={3} />
      </div>

      {/* ── Footer: frequency · battery lifetime ── */}
      <div style={{
        position:      'absolute',
        bottom:         7,
        left:           PILL_PAD,
        right:          PILL_PAD,
        display:       'flex',
        alignItems:    'baseline',
        justifyContent: 'space-between',
        gap:            3,
        pointerEvents: 'none',
      }}>
        <span style={metaFont}>{freq || '---.---'}</span>
        <span style={metaFont}>{lifetime || '--'}</span>
      </div>

      {/* RF signal gauge — hairline along the bottom edge */}
      <div style={{ position: 'absolute', bottom: 3, left: PILL_PAD, right: PILL_PAD, pointerEvents: 'none' }}>
        <MicGauge pct={signal} color="rgba(255,255,255,0.55)" height={2} />
      </div>
    </div>
  );
});

// The slot a relocated mic left behind. Same 118x80 footprint so nothing on the
// row shifts — but drawn as an empty dashed outline with no status color, glow
// or gauges, so it reads at a glance as "nothing lives here". The faint labels
// say which key it was and where that key moved to.
const EmptySlot = memo(function EmptySlot({ rfKey, movedTo }: { rfKey: string; movedTo: string }) {
  const faint = 'rgba(255,255,255,0.28)';
  return (
    <div
      style={{
        position:      'relative',
        width:          CARD_W,
        height:         CARD_H,
        borderRadius:   12,
        background:    'rgba(0,0,0,0.30)',
        border:        `2px dashed rgba(255,255,255,0.22)`,
        boxShadow:     '0 0 0 1px rgba(0,0,0,0.45)',
        boxSizing:     'border-box',
        flexShrink:     0,
        overflow:      'hidden',
      }}
    >
      <div style={{
        position: 'absolute', top: 5, left: PILL_PAD,
        fontSize: 12, fontWeight: 800, color: faint,
        letterSpacing: '0.04em', fontFamily: 'ui-monospace, monospace',
      }}>
        {shortRfKey(rfKey)}
      </div>

      {/* Centered rule — the "unused" mark. */}
      <div style={{
        position: 'absolute', inset: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <div style={{ width: 34, height: 2, borderRadius: 2, background: 'rgba(255,255,255,0.22)' }} />
      </div>

      <div style={{
        position: 'absolute', bottom: 6, left: PILL_PAD, right: PILL_PAD,
        textAlign: 'center',
        fontSize: 9, fontWeight: 700, color: faint,
        fontFamily: 'ui-monospace, monospace', letterSpacing: '0.02em', whiteSpace: 'nowrap',
      }}>
        {`→ ${shortRfKey(movedTo)}`}
      </div>
    </div>
  );
});
