'use client';

import {
  useState,
  useEffect,
  useTransition,
  useRef,
  useLayoutEffect,
  memo,
} from 'react';
import type { SongAssignment } from '@/lib/pco';
import { useRouter } from 'next/navigation';
import { syncAction } from '@/app/actions/pco';
import { renameTransmitter, toggleMute } from '@/app/actions/hardware';

// ─── Geometric Constants (TV variant) ─────────────────────────────────────────
const CANVAS_W = 1920;
const CANVAS_H = 1080;
const CARD_W   = 235;
const CARD_H   = 1075;
const CARD_Y   = 0;
const HEADER_H = 57;

const CARD_X_OFFSETS = [0, 240, 480, 720, 960, 1200, 1440, 1680];

// ─── Name / photo helpers ──────────────────────────────────────────────────────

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

function lookupPhoto(hwName: string, photoMap: Record<string, string>, pcoName?: string): string | null {
  function tryKey(k: string): string | null {
    return photoMap[k] ?? photoMap[k.toLowerCase()] ?? photoMap[k.toLowerCase().replace(/_/g, ' ')] ?? null;
  }
  // For a full name like "Bill Crawford", also try "Bill_C" and "Bill"
  function tryName(name: string): string | null {
    const direct = tryKey(name);
    if (direct) return direct;
    if (name.includes(' ')) {
      const parts = name.trim().split(/\s+/);
      const derived = `${parts[0]}_${parts.at(-1)![0]!.toUpperCase()}`;
      return tryKey(derived) ?? tryKey(parts[0]!) ?? null;
    }
    return null;
  }
  if (hwName) { const r = tryName(hwName); if (r) return r; }
  if (pcoName) { const r = tryName(pcoName); if (r) return r; }
  return null;
}

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface CardState {
  rfKey: string;
  name: string;             // PCO-assigned name
  nickname?: string;        // PCO nickname / goes-by name
  position: string;
  hardwareName: string;     // Transmitter programmed name (primary display)
  battery: number | null;
  mute: boolean | null;
  signal: number | null;
  txConnected: boolean;
  activeAntenna: 'A' | 'B' | null;
  frequency: number | null; // Operating frequency in MHz (from settings, optionally overridden by SSC)
  receiverIp: string | null;
  receiverCh: 1 | 2 | null;
  /** PCO scheduling status: 'C' confirmed, 'U' unconfirmed, 'D' declined. */
  status?: string;
  /** RF_IEM sheet says "NA" for this mic — nobody on it; ignore the TX name. */
  vacant?: boolean;
}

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
  frequency?: number | null;
}

function formatFrequency(hz: number | null): string {
  if (!hz) return '';
  const mhz = hz > 1_000_000 ? hz / 1_000_000 : hz > 1_000 ? hz / 1_000 : hz;
  return `${mhz.toFixed(3)} MHz`;
}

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
  variant: 'tv' | 'grid';
  initialCards: CardState[];
  ipChannelToRf: Record<string, string>;
  planTitle: string;
  planDate: string;
  lastSynced: string;
  monitor1RfKeys: string[];
  monitor2RfKeys: string[];
  photoMap: Record<string, string>;
  songAssignments: SongAssignment[];
}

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

// ─── Shared control hook ───────────────────────────────────────────────────────

function useCardControls(card: CardState) {
  const [muteTransition, startMuteTransition] = useTransition();
  const [renameStatus, setRenameStatus] = useState<'idle' | 'syncing' | 'done'>('idle');

  const hasControl = card.receiverIp !== null && card.receiverCh !== null;

  const handleMute = () => {
    if (!hasControl) return;
    startMuteTransition(async () => {
      await toggleMute(card.receiverIp!, card.receiverCh!, card.mute);
    });
  };

  const handleRename = async () => {
    if (!hasControl || !card.name || renameStatus !== 'idle') return;
    setRenameStatus('syncing');
    await renameTransmitter(card.receiverIp!, card.receiverCh!, card.name);
    setRenameStatus('done');
    setTimeout(() => setRenameStatus('idle'), 2000);
  };

  return { muteTransition, renameStatus, hasControl, handleMute, handleRename };
}

// ─── TV Card Sub-components ────────────────────────────────────────────────────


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
  const bars   = [1, 2, 3, 4, 5];
  const filled = signal !== null ? Math.floor(signal / 20) : 0;
  return (
    <div className="flex flex-col-reverse gap-2 w-full px-4 h-[400px]">
      {bars.map(bar => (
        <div
          key={bar}
          className={`w-full flex-1 rounded-sm transition-colors duration-300 ${
            bar <= filled ? 'bg-white shadow-[0_0_10px_rgba(255,255,255,0.3)]' : 'bg-zinc-900'
          }`}
        />
      ))}
    </div>
  );
}

// ─── TV Variant Card ──────────────────────────────────────────────────────────
// Primary name = hardware name (what's programmed into the transmitter).
// "Assigned To" label always shows the PCO name.
// Singer photo fills the body section; black header/footer remain opaque.

export const MonitorCard = memo(function MonitorCard({
  card, xIndex, rxMute, txMute, muteConfig, photoMap, songAssignments,
}: { card: CardState; xIndex: number; rxMute: boolean | null; txMute: boolean | null; muteConfig: MuteConfig; photoMap: Record<string, string>; songAssignments: SongAssignment[] }) {
  const { muteTransition, renameStatus, hasControl, handleMute, handleRename } = useCardControls(card);
  const matchedSongs = songAssignments.filter(sa => leaderMatchesCard(sa.leader, card.name, card.hardwareName, card.nickname));

  const offline    = !card.txConnected;
  const muted      = card.mute === true;
  const muteLabel  = getMuteLabel(offline, rxMute, txMute, muteConfig);
  const primaryName    = formatDisplayName(card.hardwareName || card.name || card.position || 'UNASSIGNED');
  const isInstrument   = !card.name && !!card.position;
  // Transmitter name vs PCO name. Deliberately NOT surfaced as a "mismatch"
  // warning: Sennheiser TX names cap at 8 chars, so they legitimately differ
  // ("Matt" vs "Matthew Derkis") and the alarm fired on every power-on. Kept
  // only to decide whether the PUSH TO MIC rename button is worth offering.
  const nameDiffers    = !!(card.name && (
    !card.hardwareName ||
    card.hardwareName.toLowerCase().trim() !== card.name.slice(0, 8).toLowerCase().trim()
  ));

  const borderColor = offline ? '#27272a' : '#ffffff';
  const photo       = lookupPhoto(card.hardwareName, photoMap, card.name);

  return (
    <div
      className="group"
      style={{
        position:        'absolute',
        left:             CARD_X_OFFSETS[xIndex],
        bottom:           CARD_Y,
        width:            CARD_W,
        height:           CARD_H,
        border:          `2px solid ${borderColor}`,
        borderRadius:    '12px',
        backgroundColor: 'black',
        display:         'flex',
        flexDirection:   'column',
        overflow:        'hidden',
      }}
    >
      {/* ── Header (solid black — always readable) ── */}
      <div style={{
        height:          HEADER_H,
        flexShrink:      0,
        backgroundColor: 'black',
        borderBottom:   `2px solid ${borderColor}`,
        padding:         '8px 12px',
        display:         'flex',
        flexDirection:   'column',
        justifyContent:  'center',
      }}>
        <div className="flex justify-between items-baseline">
          <span className="text-cyan-400 font-bold text-lg uppercase leading-none">{card.rfKey}</span>
        </div>
        <h2 className="text-white text-lg font-bold truncate leading-tight uppercase">
          {primaryName}
        </h2>
        {formatFrequency(card.frequency) && (
          <div style={{ fontSize: 9, fontWeight: 600, color: 'rgba(255,255,255,0.28)', fontFamily: 'ui-monospace, monospace', letterSpacing: '0.04em', lineHeight: 1, marginTop: 1 }}>
            {formatFrequency(card.frequency)}
          </div>
        )}
      </div>

      {/* ── Body (photo background + live telemetry) ── */}
      <div
        className="relative flex-1"
        style={{
          backgroundImage:    photo ? `url('${photo}')` : undefined,
          backgroundSize:     'contain',
          backgroundPosition: 'center bottom',
        }}
      >
        {/* Gradient scrim so text stays readable over photos */}
        {photo && (
          <div
            className="absolute inset-0 pointer-events-none"
            style={{ background: 'linear-gradient(to bottom, rgba(0,0,0,0.45) 0%, rgba(0,0,0,0.25) 50%, rgba(0,0,0,0.55) 100%)' }}
          />
        )}

        <div className="relative flex flex-col items-center py-8 h-full">
          {/* Instrument watermark — shown when no person is assigned to this channel */}
          {isInstrument && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none" style={{ opacity: 0.12 }}>
              <svg width="160" height="160" viewBox="0 0 24 24" fill="white">
                <path d="M9 18V5l12-2v13M9 18c0 1.657-1.343 3-3 3s-3-1.343-3-3 1.343-3 3-3 3 1.343 3 3zm12-2c0 1.657-1.343 3-3 3s-3-1.343-3-3 1.343-3 3-3 3 1.343 3 3z"/>
              </svg>
            </div>
          )}
          {offline && (
            <div className="absolute bottom-4 inset-x-0 flex flex-col items-center opacity-40 pointer-events-none">
              <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M18.36 6.64a9 9 0 1 1-12.73 0M12 2v10M12 2l-3 3m3-3l3 3" />
              </svg>
              <span className="text-sm font-black tracking-widest mt-1">NO LINK</span>
            </div>
          )}
          {!offline && (
            <>
              <div className="flex gap-4 mb-8">
                <AntennaStatus label="A" active={card.activeAntenna === 'A'} />
                <AntennaStatus label="B" active={card.activeAntenna === 'B'} />
              </div>
              <RsqiMeter signal={card.signal} />
              {muteLabel !== null && (
                <div className="mt-8 text-center">
                  {muteLabel === 'MUTE DISABLED'
                    ? <span className="text-amber-400 text-3xl font-black tracking-tighter" style={{ textShadow: '0 2px 12px rgba(0,0,0,0.8)' }}>MUTE DISABLED</span>
                    : muteLabel === 'MUTED'
                    ? <span className="text-red-500 text-6xl font-black tracking-tighter" style={{ textShadow: '0 2px 12px rgba(0,0,0,0.8)' }}>MUTED</span>
                    : <span className="text-emerald-400 text-6xl font-black tracking-tighter" style={{ textShadow: '0 2px 12px rgba(0,0,0,0.8)' }}>LIVE</span>}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* ── Footer (solid black — always readable) ── */}
      <div style={{
        flexShrink:      0,
        backgroundColor: 'black',
        padding:         '12px',
        borderTop:      `2px solid ${borderColor}`,
        minHeight:       '140px',
      }}>
        <div className="flex justify-between items-end mb-2">
          <span className="text-zinc-500 text-xs font-bold uppercase tracking-widest">Battery</span>
          <span className={`text-4xl font-black font-mono transition-colors duration-700 ${
            card.battery === null ? 'text-zinc-800' :
            card.battery < 20    ? 'text-red-500'  :
            card.battery < 50    ? 'text-amber-400' : 'text-emerald-400'
          }`}>
            {card.battery !== null ? `${card.battery}%` : '---'}
          </span>
        </div>
        <div className="flex flex-col gap-1 border-t border-zinc-800 pt-2">
          {/* Assigned To — always show the PCO name */}
          <div className="flex justify-between">
            <span className="text-zinc-500 text-[10px] uppercase font-bold">Assigned To:</span>
            <span className="text-xs font-bold truncate max-w-[130px] text-right text-zinc-300">
              {card.name || '—'}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-500 text-[10px] uppercase font-bold">Role:</span>
            <span className="text-zinc-300 text-xs font-bold truncate max-w-[140px] text-right">
              {card.position || 'N/A'}
            </span>
          </div>
          {matchedSongs.length > 0 && (
            <div className="mt-2 pt-2 border-t border-zinc-800 flex flex-col gap-1">
              {matchedSongs.map((sa, i) => (
                <div key={i} className="flex flex-col">
                  <div className="flex items-start gap-1">
                    <span className="text-cyan-400 text-[10px] font-bold shrink-0">♪</span>
                    <span className="text-zinc-200 text-[10px] font-bold flex-1 truncate">{sa.song}</span>
                    {sa.role && (
                      <span className="text-zinc-500 text-[9px] font-bold shrink-0 ml-1">{sa.role}</span>
                    )}
                  </div>
                  {/* Who has the same song in the overflow room, so the person
                      leading here knows who they are handing off to. */}
                  {sa.additionalSeating && (
                    <div className="flex items-center gap-1 pl-3">
                      <span className="text-amber-400/80 text-[8px] font-black shrink-0 tracking-widest">AS</span>
                      <span className="text-zinc-400 text-[9px] font-semibold truncate">
                        {sa.additionalSeating.leader}
                      </span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── Control Overlay (TV) ── */}
      {hasControl && !offline && (
        <div className="absolute bottom-0 left-0 right-0 flex flex-col opacity-0 group-hover:opacity-100 transition-opacity duration-150 z-10">
          {nameDiffers && (
            <button
              onClick={handleRename}
              disabled={renameStatus !== 'idle'}
              className="w-full h-[70px] bg-amber-500 text-black font-black text-2xl tracking-widest uppercase hover:bg-amber-400 active:bg-amber-600 transition-colors disabled:opacity-60"
            >
              {renameStatus === 'syncing' ? 'SYNCING...' :
               renameStatus === 'done'    ? '✓ PUSHED'  : 'PUSH TO MIC'}
            </button>
          )}
          <button
            onClick={handleMute}
            disabled={muteTransition}
            className={`w-full h-[70px] font-black text-2xl tracking-widest uppercase transition-colors disabled:opacity-60 ${
              muted
                ? 'bg-emerald-600 text-white hover:bg-emerald-500 active:bg-emerald-700'
                : 'bg-red-600   text-white hover:bg-red-500   active:bg-red-700'
            }`}
          >
            {muteTransition ? 'SYNCING...' : muted ? 'UNMUTE' : 'MUTE'}
          </button>
        </div>
      )}
    </div>
  );
});

// ─── Grid Variant Card ────────────────────────────────────────────────────────

const GridCard = memo(function GridCard({
  card, rxMute, txMute, muteConfig, photoMap, songAssignments,
}: { card: CardState; rxMute: boolean | null; txMute: boolean | null; muteConfig: MuteConfig; photoMap: Record<string, string>; songAssignments: SongAssignment[] }) {
  const { muteTransition, renameStatus, hasControl, handleMute, handleRename } = useCardControls(card);
  const matchedSongs = songAssignments.filter(sa => leaderMatchesCard(sa.leader, card.name, card.hardwareName, card.nickname));

  const offline      = !card.txConnected;
  const muted        = card.mute === true;
  const muteLabel    = getMuteLabel(offline, rxMute, txMute, muteConfig);
  const primaryName  = formatDisplayName(card.hardwareName || card.name || card.position || 'UNASSIGNED');
  const isInstrument = !card.name && !!card.position;
  // See MonitorCard: silent affordance for PUSH TO MIC, never an alarm.
  const nameDiffers  = !!(card.name && (
    !card.hardwareName ||
    card.hardwareName.toLowerCase().trim() !== card.name.slice(0, 8).toLowerCase().trim()
  ));

  const borderColor = offline ? '#27272a' : '#3f3f46';
  const filledBars  = card.signal !== null ? Math.floor(card.signal / 20) : 0;

  const batteryClass =
    card.battery === null ? 'text-zinc-700' :
    card.battery < 20    ? 'text-red-500'   :
    card.battery < 50    ? 'text-amber-400' : 'text-emerald-400';

  const photo = lookupPhoto(card.hardwareName, photoMap, card.name);

  return (
    <div
      className="group relative flex flex-col bg-black rounded-xl overflow-hidden border"
      style={{
        borderColor,
      }}
    >
      {/* ── Header: RF key + primary (hw) name ── */}
      <div
        className="flex flex-col px-3 py-2 border-b shrink-0"
        style={{ borderColor, backgroundColor: 'black' }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-cyan-400 font-black text-sm uppercase shrink-0">{card.rfKey}</span>
            <span className="text-white font-bold text-sm uppercase truncate">{primaryName}</span>
          </div>
        </div>
        {/* Assigned To label — always show the PCO name */}
        {card.name && (
          <span className="text-[10px] font-bold truncate mt-0.5 text-zinc-500">
            Assigned: {card.name}
          </span>
        )}
        {formatFrequency(card.frequency) && (
          <span style={{ fontSize: 9, fontWeight: 600, color: 'rgba(255,255,255,0.28)', fontFamily: 'ui-monospace, monospace', letterSpacing: '0.04em', display: 'block', marginTop: 1 }}>
            {formatFrequency(card.frequency)}
          </span>
        )}
      </div>

      {/* ── Body: battery + status (optional photo background) ── */}
      <div
        className="relative"
        style={{
          backgroundImage:    photo ? `url('${photo}')` : undefined,
          backgroundSize:     'contain',
          backgroundPosition: 'center bottom',
        }}
      >
        {photo && <div className="absolute inset-0 bg-black/65" />}
        {isInstrument && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none" style={{ opacity: 0.1 }}>
            <svg width="56" height="56" viewBox="0 0 24 24" fill="white">
              <path d="M9 18V5l12-2v13M9 18c0 1.657-1.343 3-3 3s-3-1.343-3-3 1.343-3 3-3 3 1.343 3 3zm12-2c0 1.657-1.343 3-3 3s-3-1.343-3-3 1.343-3 3-3 3 1.343 3 3z"/>
            </svg>
          </div>
        )}
        <div className="relative flex items-center justify-between px-3 py-3">
          <span className={`text-3xl font-black font-mono transition-colors duration-700 ${batteryClass}`}>
            {card.battery !== null ? `${card.battery}%` : '---'}
          </span>
          {muteLabel === 'MUTE DISABLED' ? (
            <span className="text-amber-400 text-sm font-black tracking-wider">MUTE DISABLED</span>
          ) : muteLabel === 'MUTED' ? (
            <span className="text-red-500 text-xl font-black tracking-tighter" style={{ textShadow: photo ? '0 1px 6px rgba(0,0,0,0.9)' : undefined }}>MUTED</span>
          ) : muteLabel === 'LIVE' ? (
            <span className="text-emerald-400 text-xl font-black tracking-tighter" style={{ textShadow: photo ? '0 1px 6px rgba(0,0,0,0.9)' : undefined }}>LIVE</span>
          ) : null}
        </div>

        {/* Signal bars + antenna */}
        {!offline && (
          <div className="relative flex items-center gap-3 px-3 pb-3">
            <div className="flex gap-1 flex-1">
              {[1, 2, 3, 4, 5].map(bar => (
                <div
                  key={bar}
                  className={`h-1.5 flex-1 rounded-full transition-colors duration-300 ${
                    bar <= filledBars ? 'bg-white' : 'bg-zinc-800'
                  }`}
                />
              ))}
            </div>
            <div className="flex gap-1 shrink-0">
              <span className={`text-[10px] font-black px-1 rounded ${
                card.activeAntenna === 'A' ? 'bg-white text-black' : 'text-zinc-700'
              }`}>A</span>
              <span className={`text-[10px] font-black px-1 rounded ${
                card.activeAntenna === 'B' ? 'bg-white text-black' : 'text-zinc-700'
              }`}>B</span>
            </div>
          </div>
        )}
      </div>

      {/* ── Footer ── */}
      <div className="mt-auto px-3 pb-3 pt-2 border-t border-zinc-900 shrink-0">
        {matchedSongs.length > 0 && (
          <div className="flex flex-col gap-0.5 mb-1.5">
            {matchedSongs.map((sa, i) => (
              <div key={i} className="flex flex-col">
                <div className="flex items-center gap-1 text-[9px] font-bold">
                  <span className="text-teal-400/70 shrink-0">♪</span>
                  <span className="text-zinc-300 truncate">{sa.song}</span>
                  {sa.role && <span className="text-zinc-500 shrink-0">· {sa.role}</span>}
                </div>
                {sa.additionalSeating && (
                  <div className="flex items-center gap-1 pl-3 text-[8px] font-bold">
                    <span className="text-amber-400/80 font-black shrink-0 tracking-widest">AS</span>
                    <span className="text-zinc-400 truncate">{sa.additionalSeating.leader}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="flex justify-between text-[10px] text-zinc-500">
          <span>{card.rfKey}</span>
          <span className="truncate max-w-[60%] text-right">{card.position || 'N/A'}</span>
        </div>
      </div>

      {/* ── Control Overlay (Grid) ── */}
      {hasControl && !offline && (
        <div className="absolute bottom-0 left-0 right-0 flex flex-col opacity-0 group-hover:opacity-100 transition-opacity duration-150 z-10">
          {nameDiffers && (
            <button
              onClick={handleRename}
              disabled={renameStatus !== 'idle'}
              className="w-full py-4 bg-amber-500 text-black font-black text-base tracking-widest uppercase hover:bg-amber-400 active:bg-amber-600 transition-colors disabled:opacity-60"
            >
              {renameStatus === 'syncing' ? 'SYNCING...' :
               renameStatus === 'done'    ? '✓ PUSHED'  : 'PUSH TO MIC'}
            </button>
          )}
          <button
            onClick={handleMute}
            disabled={muteTransition}
            className={`w-full py-4 font-black text-base tracking-widest uppercase transition-colors disabled:opacity-60 ${
              muted
                ? 'bg-emerald-600 text-white hover:bg-emerald-500 active:bg-emerald-700'
                : 'bg-red-600   text-white hover:bg-red-500   active:bg-red-700'
            }`}
          >
            {muteTransition ? 'SYNCING...' : muted ? 'UNMUTE' : 'MUTE'}
          </button>
        </div>
      )}
    </div>
  );
});

// ─── Monitor Canvas (TV variant) ──────────────────────────────────────────────

function MonitorCanvas({ rfKeys, allCards, bgImage, monitorTitle, rxMuteByRf, txMuteByRf, muteConfigByRf, photoMap, songAssignments }: {
  rfKeys: string[];
  allCards: CardState[];
  bgImage: string;
  monitorTitle: string;
  rxMuteByRf: Record<string, boolean | null>;
  txMuteByRf: Record<string, boolean | null>;
  muteConfigByRf: Record<string, MuteConfig>;
  photoMap: Record<string, string>;
  songAssignments: SongAssignment[];
}) {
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
        position:        'relative',
        width:            CANVAS_W,
        height:           CANVAS_H,
        transform:       `scale(${scale})`,
        transformOrigin: 'top left',
        backgroundImage: `url('${bgImage}')`,
        backgroundSize:  'cover',
        backgroundColor: '#050505',
      }}>
        {monitorCards.map((card, index) => (
          <MonitorCard key={card.rfKey} card={card} xIndex={index} rxMute={rxMuteByRf[card.rfKey] ?? null} txMute={txMuteByRf[card.rfKey] ?? null} muteConfig={muteConfigByRf[card.rfKey] ?? null} photoMap={photoMap} songAssignments={songAssignments} />
        ))}
      </div>
    </div>
  );
}

// ─── Main Client Component ─────────────────────────────────────────────────────

export function MicboardClient({
  variant,
  initialCards,
  ipChannelToRf,
  planTitle,
  lastSynced,
  monitor1RfKeys,
  monitor2RfKeys,
  photoMap,
  songAssignments,
}: Props) {
  const router = useRouter();
  const [cards, setCards] = useState<CardState[]>(initialCards);
  const [prevInitialCards, setPrevInitialCards] = useState<CardState[]>(initialCards);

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
  const [rxMuteByRf,     setRxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [txMuteByRf,     setTxMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [muteConfigByRf, setMuteConfigByRf] = useState<Record<string, MuteConfig>>({});
  const ipMapRef = useRef(ipChannelToRf);

  useEffect(() => { ipMapRef.current = ipChannelToRf; }, [ipChannelToRf]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('connect',    () => setWsStatus('connected'));
      socket.on('disconnect', () => setWsStatus('error'));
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
          } : c
        ));
        if (u.rxMute !== undefined)
          setRxMuteByRf(prev => ({ ...prev, [rfKey]: u.rxMute! }));
        if (u.txMute !== undefined)
          setTxMuteByRf(prev => ({ ...prev, [rfKey]: u.txMute! }));
        if (u.muteConfig !== undefined)
          setMuteConfigByRf(prev => ({ ...prev, [rfKey]: u.muteConfig! }));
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
      <div className="min-h-screen bg-black text-white p-6">
        <header className="flex justify-between items-center mb-8 border-b border-zinc-800 pb-4">
          <div>
            <h1 className="text-3xl font-black tracking-tighter">MICBOARD PRO</h1>
            <p className="text-zinc-500 text-sm font-bold uppercase tracking-widest">
              {planTitle || 'NO PLAN LOADED'}
            </p>
            <p className="text-zinc-700 text-[10px] font-mono uppercase">Last Sync: {lastSynced}</p>
          </div>
          <div className="flex items-center gap-6">
            <div className="text-right">
              <p className="text-zinc-500 text-[10px] font-bold uppercase">Socket</p>
              <span className={`text-xs font-bold ${
                wsStatus === 'connected' ? 'text-emerald-400' : 'text-red-500'
              }`}>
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

        {variant === 'grid' && (
          cards.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-24 text-center">
              <p className="text-zinc-600 text-sm font-bold uppercase tracking-widest">No receivers configured</p>
              <p className="text-zinc-700 text-xs mt-2">Add receivers in Admin → Receiver Configuration, or set RECEIVER_IPS in .env.local</p>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-4 gap-4">
              {cards.map(card => <GridCard key={card.rfKey} card={card} rxMute={rxMuteByRf[card.rfKey] ?? null} txMute={txMuteByRf[card.rfKey] ?? null} muteConfig={muteConfigByRf[card.rfKey] ?? null} photoMap={photoMap} songAssignments={songAssignments} />)}
            </div>
          )
        )}

        {variant === 'tv' && (
          <>
            <MonitorCanvas
              monitorTitle="Left Display — Monitor 1"
              rfKeys={monitor1RfKeys}
              allCards={cards}
              bgImage="/LEFT SCREEN.png"
              rxMuteByRf={rxMuteByRf}
              txMuteByRf={txMuteByRf}
              muteConfigByRf={muteConfigByRf}
              photoMap={photoMap}
              songAssignments={songAssignments}
            />
            <MonitorCanvas
              monitorTitle="Right Display — Monitor 2"
              rfKeys={monitor2RfKeys}
              allCards={cards}
              bgImage="/RIGHT SCREEN.png"
              rxMuteByRf={rxMuteByRf}
              txMuteByRf={txMuteByRf}
              muteConfigByRf={muteConfigByRf}
              photoMap={photoMap}
              songAssignments={songAssignments}
            />
          </>
        )}
      </div>
    </>
  );
}
