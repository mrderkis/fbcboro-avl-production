'use client';

import { useState, useEffect, useRef, useLayoutEffect } from 'react';
import { MonitorCard, type CardState } from '@/app/micboard/MicboardClient';

// ─── Constants (mirror MicboardClient) ────────────────────────────────────────
const CANVAS_W = 1920;
const CANVAS_H = 1080;

interface SscUpdate {
  receiverIp: string;
  channel: 1 | 2;
  battery: number | null;
  mute: boolean | null;
  signal: number | null;
  txConnected: boolean;
  txName: string | null;
  activeAntenna: 'A' | 'B' | null;
}

interface Props {
  initialCards: CardState[];
  ipChannelToRf: Record<string, string>;
}

export function MonitorDisplayClient({ initialCards, ipChannelToRf }: Props) {
  const [cards, setCards] = useState<CardState[]>(initialCards);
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
          } : c
        ));
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  return (
    <>
      <style>{`
        @keyframes amberPulse {
          0%, 100% { box-shadow: 0 0 8px rgba(245,158,11,0.15); }
          50%       { box-shadow: 0 0 32px rgba(245,158,11,0.7); }
        }
      `}</style>
      {/* Fixed full-viewport container — no scroll, no chrome */}
      <div
        ref={containerRef}
        style={{ position: 'fixed', inset: 0, overflow: 'hidden', background: 'black' }}
      >
        <div style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: CANVAS_W,
          height: CANVAS_H,
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
          backgroundColor: '#050505',
        }}>
          {cards.map((card, index) => (
            <MonitorCard key={card.rfKey} card={card} xIndex={index} />
          ))}
        </div>
      </div>
    </>
  );
}
