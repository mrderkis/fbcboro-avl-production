'use client';

import {
  useState,
  useEffect,
  useTransition,
  useRef,
  useCallback,
  useLayoutEffect,
  memo,
} from 'react';
import { useRouter } from 'next/navigation';
import { syncAction } from '@/app/actions/pco';

// ─── Geometric Constants ───────────────────────────────────────────────────────
const CANVAS_W = 1920;
const CANVAS_H = 1080;
const CARD_W   = 235;
const CARD_H   = 1075;
const CARD_Y   = 0; 
const HEADER_H = 57;

// Positioning logic: 8 cards per screen at 240px intervals (as per your CSS)
const CARD_X_OFFSETS = [0, 240, 480, 720, 960, 1200, 1440, 1680];

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface CardState {
  rfKey: string;
  name: string;             // PCO Name
  position: string;         // PCO Position
  hardwareName: string;     // Sennheiser Transmitter Name
  battery: number | null;
  mute: boolean | null;
  signal: number | null;
  txConnected: boolean;
  activeAntenna: 'A' | 'B' | null;
}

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
  planTitle: string;
  planDate: string;
  lastSynced: string;
  monitor1RfKeys: string[];
  monitor2RfKeys: string[];
}

// ─── Visual Sub-Components ─────────────────────────────────────────────────────

function NoLinkIcon() {
  return (
    <div className="flex flex-col items-center opacity-20">
      <svg width="120" height="120" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1">
        <path d="M18.36 6.64a9 9 0 1 1-12.73 0M12 2v10M12 2l-3 3m3-3l3 3" />
      </svg>
      <span className="text-4xl font-bold mt-4 tracking-widest">NO LINK</span>
    </div>
  );
}

function AntennaStatus({ active, label }: { active: boolean; label: string }) {
  return (
    <div className={`flex items-center justify-center w-20 h-12 rounded border-2 transition-colors ${
      active ? 'bg-white border-white text-black' : 'bg-transparent border-zinc-800 text-zinc-700'
    }`}>
      <span className="text-2xl font-black">{label}</span>
    </div>
  );
}

function RsqiMeter({ signal }: { signal: number | null }) {
  const bars = [1, 2, 3, 4, 5];
  const filledCount = signal !== null ? Math.floor(signal / 20) : 0;
  
  return (
    <div className="flex flex-col-reverse gap-2 w-full px-4 h-[400px]">
      {bars.map((bar) => (
        <div 
          key={bar}
          className={`w-full flex-1 rounded-sm transition-colors duration-300 ${
            bar <= filledCount ? 'bg-white shadow-[0_0_10px_rgba(255,255,255,0.3)]' : 'bg-zinc-900'
          }`}
        />
      ))}
    </div>
  );
}

// ─── Individual Mic Card ───────────────────────────────────────────────────────

const MonitorCard = memo(function MonitorCard({ card, xIndex }: { card: CardState; xIndex: number }) {
  const offline = !card.txConnected;
  const muted = card.mute === true;
  
  // Logic: Compare names (normalized) to alert if PCO doesn't match Hardware
  const isMismatched = card.name && card.hardwareName && 
    card.name.toLowerCase().trim() !== card.hardwareName.toLowerCase().trim();

  const borderColor = offline ? '#27272a' : isMismatched ? '#f59e0b' : '#ffffff';

  return (
    <div
      style={{
        position: 'absolute',
        left: CARD_X_OFFSETS[xIndex],
        bottom: CARD_Y,
        width: CARD_W,
        height: CARD_H,
        border: `2px solid ${borderColor}`,
        borderRadius: '12px',
        backgroundColor: 'black',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        overflow: 'hidden',
        boxShadow: isMismatched ? undefined : 'none',
        animation: isMismatched ? 'amberPulse 2.5s ease-in-out infinite' : undefined,
      }}
    >
      <div style={{
        height: HEADER_H,
        backgroundColor: 'black',
        borderBottom: `2px solid ${borderColor}`,
        padding: '8px 12px',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center'
      }}>
        <div className="flex justify-between items-baseline">
          <span className="text-cyan-400 font-bold text-lg uppercase leading-none">{card.rfKey}</span>
          {isMismatched && (
            <span className="text-amber-500 text-[10px] font-black animate-pulse">MISMATCH</span>
          )}
        </div>
        <h2 className="text-white text-lg font-bold truncate leading-tight uppercase">
          {card.name || 'UNASSIGNED'}
        </h2>
      </div>

      <div className="relative flex-1 flex flex-col items-center py-8">
        {offline ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <NoLinkIcon />
          </div>
        ) : (
          <>
            <div className="flex gap-4 mb-8">
              <AntennaStatus label="A" active={card.activeAntenna === 'A'} />
              <AntennaStatus label="B" active={card.activeAntenna === 'B'} />
            </div>
            <RsqiMeter signal={card.signal} />
            <div className="mt-8 text-center">
              {muted ? (
                <span className="text-red-500 text-6xl font-black tracking-tighter">MUTED</span>
              ) : (
                <span className="text-emerald-400 text-6xl font-black tracking-tighter">LIVE</span>
              )}
            </div>
          </>
        )}
      </div>

      <div style={{
        backgroundColor: 'black',
        padding: '12px',
        borderTop: `2px solid ${borderColor}`,
        minHeight: '140px'
      }}>
        <div className="flex justify-between items-end mb-2">
          <span className="text-zinc-500 text-xs font-bold uppercase tracking-widest">Battery</span>
          <span className={`text-4xl font-black font-mono transition-colors duration-700 ${
            card.battery === null ? 'text-zinc-800' :
            card.battery < 20 ? 'text-red-500' :
            card.battery < 50 ? 'text-amber-400' : 'text-emerald-400'
          }`}>
            {card.battery !== null ? `${card.battery}%` : '---'}
          </span>
        </div>
        
        <div className="flex flex-col gap-1 border-t border-zinc-800 pt-2">
          <div className="flex justify-between">
            <span className="text-zinc-500 text-[10px] uppercase font-bold">HW Name:</span>
            <span className={`text-xs font-bold ${isMismatched ? 'text-amber-500' : 'text-zinc-300'}`}>
              {card.hardwareName || 'N/A'}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-500 text-[10px] uppercase font-bold">Role:</span>
            <span className="text-zinc-300 text-xs font-bold truncate max-w-[140px]">
              {card.position || 'N/A'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
});

// ─── Monitor Canvas ────────────────────────────────────────────────────────────

function MonitorCanvas({ rfKeys, allCards, bgImage, monitorTitle }: { rfKeys: string[]; allCards: CardState[]; bgImage: string; monitorTitle: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);

  useLayoutEffect(() => {
    const handleResize = () => {
      if (containerRef.current) setScale(containerRef.current.offsetWidth / CANVAS_W);
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const monitorCards = allCards.filter(c => rfKeys.includes(c.rfKey));

  return (
    <div ref={containerRef} className="w-full overflow-hidden bg-zinc-950 rounded-xl mb-12">
      <div className="px-4 py-2 bg-zinc-900">
        <span className="text-zinc-500 text-xs font-bold tracking-widest uppercase">{monitorTitle}</span>
      </div>
      <div style={{
          position: 'relative',
          width: CANVAS_W,
          height: CANVAS_H,
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
          backgroundImage: `url('${bgImage}')`,
          backgroundSize: 'cover',
          backgroundColor: '#050505'
      }}>
        {monitorCards.map((card, index) => (
          <MonitorCard key={card.rfKey} card={card} xIndex={index} />
        ))}
      </div>
    </div>
  );
}

// ─── Main Client Component ─────────────────────────────────────────────────────

export function MicboardClient({
  initialCards,
  ipChannelToRf,
  planTitle,
  planDate,
  lastSynced,
  monitor1RfKeys,
  monitor2RfKeys
}: Props) {
  const router = useRouter();
  const [cards, setCards] = useState<CardState[]>(initialCards);
  
  // FIXED: Track the last version of initialCards we synced to state
  const [prevInitialCards, setPrevInitialCards] = useState<CardState[]>(initialCards);

  // FIXED: Update state DURING render if initialCards (props) change
  // This avoids the "setState in useEffect" cascading render error.
  if (initialCards !== prevInitialCards) {
    setPrevInitialCards(initialCards);
    const liveMap = new Map(cards.map(c => [c.rfKey, c]));
    setCards(initialCards.map(fresh => {
      const existing = liveMap.get(fresh.rfKey);
      if (!existing) return fresh;
      return { ...existing, name: fresh.name, position: fresh.position };
    }));
  }

  const [wsStatus, setWsStatus] = useState<'connecting' | 'connected' | 'error'>('connecting');
  const [isPending, startTransition] = useTransition();
  const ipMapRef = useRef(ipChannelToRf);

  useEffect(() => { ipMapRef.current = ipChannelToRf; }, [ipChannelToRf]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('connect', () => setWsStatus('connected'));
      socket.on('disconnect', () => setWsStatus('error'));
      socket.on('ssc:update', (u: SscUpdate) => {
        const rfKey = ipMapRef.current[`${u.receiverIp}:${u.channel}`];
        if (!rfKey) return;
        setCards(prev => prev.map(c => 
          c.rfKey === rfKey ? { 
            ...c, 
            battery: u.battery, 
            mute: u.mute, 
            signal: u.signal, 
            txConnected: u.txConnected, 
            hardwareName: u.txName || '',
            activeAntenna: u.activeAntenna
          } : c
        ));
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  const handleSync = () => {
    startTransition(async () => {
      await syncAction();
      router.refresh();
    });
  };

  return (
    <>
    <style>{`
      @keyframes amberPulse {
        0%, 100% { box-shadow: 0 0 8px rgba(245,158,11,0.15); }
        50%       { box-shadow: 0 0 32px rgba(245,158,11,0.7); }
      }
    `}</style>
    <div className="min-h-screen bg-black text-white p-6">
      <header className="flex justify-between items-center mb-8 border-b border-zinc-800 pb-4">
        <div>
          <h1 className="text-3xl font-black tracking-tighter">MICBOARD PRO</h1>
          <p className="text-zinc-500 text-sm font-bold uppercase tracking-widest">{planTitle || 'NO PLAN LOADED'}</p>
          <p className="text-zinc-700 text-[10px] font-mono uppercase">Last Sync: {lastSynced}</p>
        </div>
        <div className="flex items-center gap-6">
          <div className="text-right">
            <p className="text-zinc-500 text-[10px] font-bold uppercase">Socket Status</p>
            <span className={`text-xs font-bold ${wsStatus === 'connected' ? 'text-emerald-400' : 'text-red-500'}`}>
              {wsStatus.toUpperCase()}
            </span>
          </div>
          <button 
            onClick={handleSync}
            disabled={isPending}
            className="bg-white text-black px-6 py-2 rounded font-bold hover:bg-zinc-200 transition-colors disabled:opacity-50"
          >
            {isPending ? 'SYNCING...' : 'REFRESH PCO'}
          </button>
        </div>
      </header>

      <MonitorCanvas monitorTitle="Left Display - Monitor 1" rfKeys={monitor1RfKeys} allCards={cards} bgImage="/LEFT SCREEN.png" />
      <MonitorCanvas monitorTitle="Right Display - Monitor 2" rfKeys={monitor2RfKeys} allCards={cards} bgImage="/RIGHT SCREEN.png" />
    </div>
    </>
  );
}