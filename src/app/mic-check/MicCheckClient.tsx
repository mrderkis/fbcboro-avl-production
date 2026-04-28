'use client';

import { useState, useEffect, useRef } from 'react';
import type { CardState } from '@/app/micboard/MicboardClient';

interface SscUpdate {
  receiverIp: string;
  channel: 1 | 2;
  mute: boolean | null;
  battery: number | null;
  signal: number | null;
  txName: string | null;
}

interface Props {
  initialCards: CardState[];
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

export function MicCheckClient({ initialCards, ipChannelToRf }: Props) {
  const [cards, setCards] = useState<CardState[]>(initialCards);
  const ipChannelToRfRef = useRef(ipChannelToRf);
  useEffect(() => { ipChannelToRfRef.current = ipChannelToRf; }, [ipChannelToRf]);

  // Make the page background transparent for OBS browser source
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

  // Socket.io — same subscription pattern as MonitorDisplayClient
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
            mute:    u.mute    !== null ? u.mute    : c.mute,
            battery: u.battery !== null ? u.battery : c.battery,
            signal:  u.signal  !== null ? u.signal  : c.signal,
          }
        ));
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  if (cards.length === 0) {
    return (
      <div
        style={{
          position:       'fixed',
          inset:           0,
          background:     'transparent',
          display:        'flex',
          alignItems:     'flex-end',
          justifyContent: 'center',
          padding:         24,
        }}
      >
        <div
          style={{
            background:   'rgba(0,0,0,0.7)',
            borderRadius:  16,
            padding:      '20px 36px',
            color:        'rgba(255,255,255,0.45)',
            fontSize:      14,
          }}
        >
          No mic assignments — run a PCO sync first
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        position:       'fixed',
        inset:           0,
        background:     'transparent',
        display:        'flex',
        alignItems:     'flex-end',
        justifyContent: 'center',
      }}
    >
      {/* Bottom HUD strip */}
      <div
        style={{
          display:        'flex',
          alignItems:     'center',
          justifyContent: 'center',
          flexWrap:       'wrap',
          gap:             20,
          padding:        '18px 40px 30px',
          width:          '100%',
          background:     'rgba(0,0,0,0.75)',
          backdropFilter: 'blur(10px)',
          borderTop:      '1px solid rgba(255,255,255,0.07)',
        }}
      >
        {cards.map(card => {
          const hasData  = card.battery !== null || card.signal !== null;
          const isMuted  = card.mute === true;
          const isLive   = hasData && !isMuted;
          const initials = getInitials(card.name || card.hardwareName || card.rfKey);
          const label    = (card.name || card.hardwareName || '').split(' ')[0] || card.rfKey;

          const boxShadow = isLive
            ? '0 0 0 3px rgba(16,185,129,0.95), 0 0 28px 8px rgba(16,185,129,0.45)'
            : 'none';

          return (
            <div
              key={card.rfKey}
              style={{
                display:        'flex',
                flexDirection:  'column',
                alignItems:     'center',
                gap:             8,
                opacity:         hasData ? 1 : 0.3,
                transition:     'opacity 0.4s ease',
              }}
            >
              {/* RF key above circle */}
              <div
                style={{
                  fontSize:      10,
                  fontWeight:    700,
                  color:        'rgba(255,255,255,0.4)',
                  letterSpacing: '0.1em',
                }}
              >
                {card.rfKey}
              </div>

              {/* Circle */}
              <div
                style={{
                  position:        'relative',
                  width:            90,
                  height:           90,
                  borderRadius:    '50%',
                  backgroundColor: 'rgba(18,18,18,0.94)',
                  border:          '2px solid rgba(255,255,255,0.13)',
                  boxShadow,
                  display:         'flex',
                  alignItems:      'center',
                  justifyContent:  'center',
                  flexShrink:       0,
                  transition:      'box-shadow 0.35s ease',
                }}
              >
                {/* Initials */}
                <span
                  style={{
                    fontSize:      26,
                    fontWeight:    800,
                    color:         '#fff',
                    letterSpacing: '-1px',
                    lineHeight:     1,
                    pointerEvents: 'none',
                  }}
                >
                  {initials}
                </span>

                {/* Muted overlay */}
                {isMuted && (
                  <div
                    style={{
                      position:        'absolute',
                      inset:            0,
                      borderRadius:    '50%',
                      backgroundColor: 'rgba(220,38,38,0.88)',
                      display:         'flex',
                      alignItems:      'center',
                      justifyContent:  'center',
                    }}
                  >
                    <svg width="44" height="44" viewBox="0 0 44 44" fill="none">
                      <line x1="12" y1="12" x2="32" y2="32" stroke="white" strokeWidth="4.5" strokeLinecap="round"/>
                      <line x1="32" y1="12" x2="12" y2="32" stroke="white" strokeWidth="4.5" strokeLinecap="round"/>
                    </svg>
                  </div>
                )}
              </div>

              {/* Name below circle */}
              <div
                style={{
                  fontSize:      13,
                  fontWeight:    600,
                  color:         isLive ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.4)',
                  letterSpacing: '0.02em',
                  whiteSpace:   'nowrap',
                  transition:   'color 0.35s ease',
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
