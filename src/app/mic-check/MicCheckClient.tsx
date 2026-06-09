'use client';

import { useState, useEffect, useRef } from 'react';
import type { CardState } from '@/app/micboard/MicboardClient';
import { loadDisplayDataAction } from '@/app/actions/displays';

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
}

/** Vertical anchor for the producer board on the screen. */
export type MicCheckAlign = 'top' | 'center' | 'bottom';

interface Props {
  initialCards:  CardState[];
  ipChannelToRf: Record<string, string>;
  mode:          MicCheckMode;
  /** Producer board vertical placement (default 'center'). */
  align?:        MicCheckAlign;
}

// 16 cards across a 1920-wide screen with a 1px gap: 16×118 + 15×1 = 1903 ≤ 1920.
// (Producer row is nowrap, so it never breaks regardless.)
const CARD_W = 118;
const CARD_H = 80;
const PROD_GAP = 1;

/** Display a long RF key compactly: ACOUSTIC → ACO. */
function shortRfKey(rfKey: string): string {
  return rfKey === 'ACOUSTIC' ? 'ACO' : rfKey;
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

export function MicCheckClient({ initialCards, ipChannelToRf, mode, align = 'center' }: Props) {
  const [cards, setCards] = useState<CardState[]>(initialCards);
  const [rxMuteByRf,     setRxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [txMuteByRf,     setTxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [muteConfigByRf, setMuteConfigByRf] = useState<Record<string, MuteConfig>>({});

  const ipChannelToRfRef = useRef(ipChannelToRf);
  useEffect(() => { ipChannelToRfRef.current = ipChannelToRf; }, [ipChannelToRf]);

  // Transparent background so this can overlay a stage feed (both modes — the
  // producer view is meant to sit on a 1920×1080 output, but stays transparent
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
        setCards(prev => prev.map(c =>
          c.rfKey !== rfKey ? c : {
            ...c,
            mute:        u.mute    !== null ? u.mute    : c.mute,
            battery:     u.battery !== null ? u.battery : c.battery,
            signal:      u.signal  !== null ? u.signal  : c.signal,
            txConnected: u.txConnected !== undefined ? u.txConnected : c.txConnected,
          }
        ));
        if (u.rxMute     !== undefined) setRxMuteByRf(    prev => ({ ...prev, [rfKey]: u.rxMute! }));
        if (u.txMute     !== undefined) setTxMuteByRf(    prev => ({ ...prev, [rfKey]: u.txMute! }));
        if (u.muteConfig !== undefined) setMuteConfigByRf(prev => ({ ...prev, [rfKey]: u.muteConfig! }));
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  // Periodic assignment refresh (30s, no external API) so initials/positions
  // stay current on the always-on producer board without a manual reload.
  useEffect(() => {
    let alive = true;
    const id = setInterval(() => {
      void loadDisplayDataAction().then(data => {
        if (!alive) return;
        setCards(prev => prev.map(c => {
          const a = data.assignments[c.rfKey];
          return a
            ? { ...c, name: a.name, position: a.position, nickname: a.nickname }
            : { ...c, name: '', position: '', nickname: undefined };
        }));
      }).catch(() => {});
    }, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const statusOf = (c: CardState): MicStatus => {
    if (c.txConnected === false) return 'off';
    return isMicMuted(false, rxMuteByRf[c.rfKey] ?? null, txMuteByRf[c.rfKey] ?? null, muteConfigByRf[c.rfKey] ?? null)
      ? 'muted'
      : 'live';
  };

  // ── Overlay mode: transparent, only muted mics, bottom-centered ──────────────
  if (mode === 'overlay') {
    const muted = cards.filter(c => statusOf(c) === 'muted');
    if (muted.length === 0) return null;
    return (
      <div style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', pointerEvents: 'none' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, justifyContent: 'center', padding: '24px 40px 36px' }}>
          {muted.map(c => <MicPill key={c.rfKey} card={c} status="muted" />)}
        </div>
      </div>
    );
  }

  // ── Producer mode: always show all 16 on ONE row (no wrap), anchored top /
  //    center / bottom. No horizontal padding so the full row width is available.
  const vAlign = align === 'top' ? 'flex-start' : align === 'bottom' ? 'flex-end' : 'center';
  return (
    <div style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: vAlign, justifyContent: 'center', pointerEvents: 'none' }}>
      <div style={{ display: 'flex', flexWrap: 'nowrap', gap: PROD_GAP, justifyContent: 'center', paddingTop: 8, paddingBottom: 8 }}>
        {cards.map(c => <MicPill key={c.rfKey} card={c} status={statusOf(c)} />)}
      </div>
    </div>
  );
}

// ─── One mic pill ────────────────────────────────────────────────────────────────

function MicPill({ card, status }: { card: CardState; status: MicStatus }) {
  const assigned = !!(card.name || card.nickname);
  const initials = assigned ? getInitials(card.nickname || card.name) : 'NA';

  // off → greyscale; muted → yellow gradient; live → green gradient.
  const bg =
    status === 'off'
      ? 'linear-gradient(160deg, #3a3a3e 0%, #232327 100%)'
      : status === 'muted'
        ? 'linear-gradient(160deg, #d9a521 0%, #8a6310 100%)'
        : 'linear-gradient(160deg, #1faa54 0%, #0c5e2e 100%)';
  const border =
    status === 'off' ? 'rgba(255,255,255,0.10)'
    : status === 'muted' ? 'rgba(255,221,87,0.85)'
    : 'rgba(110,231,140,0.7)';
  const rfColor = status === 'off' ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.85)';
  const initialsColor = status === 'off' ? 'rgba(255,255,255,0.55)' : '#fff';
  const posColor = status === 'off' ? 'rgba(255,255,255,0.40)' : 'rgba(255,255,255,0.75)';

  return (
    <div
      style={{
        position:      'relative',
        width:          CARD_W,
        height:         CARD_H,
        borderRadius:   12,
        background:     bg,
        border:        `2px solid ${border}`,
        boxShadow:      status === 'off'
          ? '0 2px 8px rgba(0,0,0,0.4)'
          : `0 2px 14px rgba(0,0,0,0.5), 0 0 18px ${status === 'muted' ? 'rgba(217,165,33,0.4)' : 'rgba(31,170,84,0.35)'}`,
        display:        'flex',
        flexDirection:  'column',
        justifyContent: 'space-between',
        padding:        '5px 8px 6px',
        flexShrink:      0,
        filter:         status === 'off' ? 'grayscale(1)' : undefined,
      }}
    >
      {/* RF key, top-left */}
      <div style={{
        fontSize:      12,
        fontWeight:    800,
        color:         rfColor,
        letterSpacing: '0.04em',
        fontFamily:   'ui-monospace, monospace',
        textShadow:   '0 1px 3px rgba(0,0,0,0.6)',
      }}>
        {shortRfKey(card.rfKey)}
      </div>

      {/* Initials — the prominent element */}
      <div style={{
        position:      'absolute',
        inset:          0,
        display:       'flex',
        alignItems:    'center',
        justifyContent: 'center',
        fontSize:       assigned ? 30 : 22,
        fontWeight:     900,
        color:          initialsColor,
        letterSpacing: '-0.5px',
        textShadow:    '0 2px 6px rgba(0,0,0,0.5)',
        pointerEvents: 'none',
      }}>
        {initials}
      </div>

      {/* Position, bottom — secondary */}
      <div style={{
        fontSize:      9,
        fontWeight:    600,
        color:         posColor,
        letterSpacing: '0.02em',
        textTransform: 'uppercase',
        whiteSpace:   'nowrap',
        overflow:     'hidden',
        textOverflow: 'ellipsis',
        textShadow:   '0 1px 3px rgba(0,0,0,0.6)',
        textAlign:    'right',
      }}>
        {assigned ? (card.position || ' ') : ' '}
      </div>
    </div>
  );
}
