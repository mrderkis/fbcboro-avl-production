'use client';

import { useState, useEffect, useRef } from 'react';
import type { CardState } from '@/app/micboard/MicboardClient';

type MuteConfig = 'off' | 'rf_mute' | 'af_mute' | null;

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

interface Props {
  initialCards:  CardState[];
  ipChannelToRf: Record<string, string>;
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

// Same priority hierarchy used on /monitor1 + /monitor2 — derived from the
// EW-DX Companion module. Only return true when the receiver/TX is actively
// muted; offline ("no link") and MUTE DISABLED don't count.
function isMicMuted(
  offline:   boolean,
  rx:        boolean | null,
  tx:        boolean | null,
  config:    MuteConfig,
): boolean {
  if (offline)          return false;
  if (config === 'off') return false; // MUTE DISABLED — not actually muted
  if (rx === true)      return true;
  if (tx === true)      return true;
  return false;
}

export function MicCheckClient({ initialCards, ipChannelToRf }: Props) {
  const [cards, setCards] = useState<CardState[]>(initialCards);
  // Mute detail is tracked separately so we can replicate the monitor's
  // hierarchy without widening CardState everywhere.
  const [rxMuteByRf,     setRxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [txMuteByRf,     setTxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [muteConfigByRf, setMuteConfigByRf] = useState<Record<string, MuteConfig>>({});

  const ipChannelToRfRef = useRef(ipChannelToRf);
  useEffect(() => { ipChannelToRfRef.current = ipChannelToRf; }, [ipChannelToRf]);

  // Transparent page — designed to be overlaid on the stage display feed.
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

  // Only display mics that are actively muted. Live/off/no-link → invisible.
  const mutedCards = cards.filter(c => {
    const offline = c.txConnected === false;
    return isMicMuted(offline, rxMuteByRf[c.rfKey] ?? null, txMuteByRf[c.rfKey] ?? null, muteConfigByRf[c.rfKey] ?? null);
  });

  if (mutedCards.length === 0) return null;

  return (
    <div
      style={{
        position:       'fixed',
        inset:           0,
        background:     'transparent',
        display:        'flex',
        alignItems:     'flex-end',
        justifyContent: 'center',
        pointerEvents:  'none',
      }}
    >
      <div
        style={{
          display:        'flex',
          alignItems:     'flex-end',
          justifyContent: 'center',
          flexWrap:       'wrap',
          gap:             20,
          padding:        '24px 40px 36px',
        }}
      >
        {mutedCards.map(card => {
          const initials = getInitials(card.name || card.hardwareName || card.rfKey);
          const label    = (card.name || card.hardwareName || '').split(' ')[0] || card.rfKey;

          return (
            <div
              key={card.rfKey}
              style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}
            >
              {/* RF key above circle */}
              <div
                style={{
                  fontSize:      11,
                  fontWeight:    700,
                  color:        '#fff',
                  letterSpacing: '0.1em',
                  textShadow:   '0 1px 4px rgba(0,0,0,0.9)',
                }}
              >
                {card.rfKey}
              </div>

              {/* Muted circle */}
              <div
                style={{
                  position:        'relative',
                  width:            90,
                  height:           90,
                  borderRadius:    '50%',
                  backgroundColor: 'rgba(220,38,38,0.92)',
                  border:          '3px solid rgba(255,255,255,0.85)',
                  boxShadow:       '0 4px 18px rgba(0,0,0,0.6), 0 0 30px rgba(220,38,38,0.55)',
                  display:         'flex',
                  alignItems:      'center',
                  justifyContent:  'center',
                  flexShrink:       0,
                }}
              >
                <span
                  style={{
                    position:      'absolute',
                    fontSize:      26,
                    fontWeight:    800,
                    color:         'rgba(255,255,255,0.4)',
                    letterSpacing: '-1px',
                    lineHeight:     1,
                  }}
                >
                  {initials}
                </span>
                <svg width="56" height="56" viewBox="0 0 44 44" fill="none" style={{ position: 'relative' }}>
                  <line x1="12" y1="12" x2="32" y2="32" stroke="white" strokeWidth="4.5" strokeLinecap="round" />
                  <line x1="32" y1="12" x2="12" y2="32" stroke="white" strokeWidth="4.5" strokeLinecap="round" />
                </svg>
              </div>

              {/* Name below circle */}
              <div
                style={{
                  fontSize:      14,
                  fontWeight:    700,
                  color:        '#fff',
                  letterSpacing: '0.02em',
                  whiteSpace:   'nowrap',
                  textShadow:   '0 1px 4px rgba(0,0,0,0.9)',
                }}
              >
                {label}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
