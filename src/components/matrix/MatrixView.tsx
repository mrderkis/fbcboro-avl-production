'use client';

import { useState, useEffect, useRef } from 'react';
import Image from 'next/image';
import { POSITION_ALIASES, abbreviatePosition } from '@/lib/positionLabels';
import {
  fetchMatrixPlans,
  getIgnoredSettings,
  fetchSpecialPlans,
} from '@/app/actions/matrix';
import type {
  TeamCategory,
  TeamMember,
  PlanItem,
  DashboardPlan,
  SpecialPlan,
} from '@/app/actions/matrix';
import { DEFAULT_SIZING, type DisplayConfig, type DisplaySizing } from '@/config/matrixDisplays';
import { stripParkedSections, splitSpecialPlans } from '@/config/specialSections';

// ─── Brand Theme ──────────────────────────────────────────────────────────────

const BRAND_THEME = {
  typography: {
    setlist: 'text-[length:calc(20px*var(--mx-text,1))]',
    name: 'text-[length:calc(22px*var(--mx-text,1))]',
  },
  layout: {
    rosterSlotHeight: 'h-[calc(30px*var(--mx-text,1))]',
    setlistSlotHeight: 'min-h-[calc(30px*var(--mx-text,1))]',
  },
};

// ─── Types ────────────────────────────────────────────────────────────────────

interface TeamVisibilityState {
  vocalists: boolean;
  rhythm: boolean;
  tech: boolean;
  safety: boolean;
  orchestra: boolean;
  additionalSeating: boolean;
  [key: string]: boolean;
}

export interface MatrixViewProps {
  initialShowTeams?: TeamVisibilityState;
  hideControls?: boolean;
  initialServiceCount?: number;
  showSpecials?: boolean;
  /** Hide FUTURE WEEKS / FOR CONSIDERATION / CHRISTMAS and the songs under them. */
  hideParkedSections?: boolean;
  /** Split the specials into two narrower columns instead of one. */
  splitSpecials?: boolean;
  isBroadcast?: boolean;
  /**
   * This display's key in displays.json. When set, the screen re-configures
   * itself the moment the Command Center saves — no reload, no walking out to
   * the booth. Omitted on /matrix, where the operator drives the controls.
   */
  displayKey?: string;
  /** Per-URL size tuning from the Command Center (zoom, text, setlist, specials width). */
  sizing?: DisplaySizing;
}

// ─── Auto-scrolling region ────────────────────────────────────────────────────

/**
 * A scroll container that, on unattended displays, drifts slowly to the bottom,
 * holds, and drifts back to the top — forever.
 *
 * Nothing on a booth screen ever gets scrolled by hand, so anything past the
 * fold is simply lost: turn the choir / orchestra / add'l-seating sections on
 * and the roster grows past the card, taking DECLINED and BLOCKOUTS with it.
 * The travel is slow enough to read at a glance and pauses at both ends.
 *
 * `scrollHeight` is re-read every frame, so the loop adapts on its own when a
 * sync adds or drops rows — and parks at the top while nothing overflows.
 */
const AUTO_SCROLL_PX_PER_SEC = 16;
const AUTO_SCROLL_HOLD_MS = 4500;

/**
 * Smallest a Choir / Specials card may be squeezed to — its header bar plus a
 * row or two, so a card never collapses to a bare label.
 */
const SPECIAL_CARD_MIN_PX = 110;

function AutoScroll({
  enabled,
  className,
  children,
}: {
  enabled: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;

    let raf = 0;
    let last = performance.now();
    let pos = 0;
    let dir: 1 | -1 = 1;
    let holdUntil = last + AUTO_SCROLL_HOLD_MS;

    const step = (now: number) => {
      raf = requestAnimationFrame(step);
      const dt = (now - last) / 1000;
      last = now;

      const max = el.scrollHeight - el.clientHeight;
      if (max <= 1) {
        pos = 0;
        dir = 1;
        holdUntil = now + AUTO_SCROLL_HOLD_MS;
        if (el.scrollTop !== 0) el.scrollTop = 0;
        return;
      }
      if (now < holdUntil) return;

      pos = Math.min(Math.max(pos + dir * AUTO_SCROLL_PX_PER_SEC * dt, 0), max);
      if (pos >= max) { dir = -1; holdUntil = now + AUTO_SCROLL_HOLD_MS; }
      else if (pos <= 0) { dir = 1; holdUntil = now + AUTO_SCROLL_HOLD_MS; }
      el.scrollTop = pos;
    };

    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [enabled]);

  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}

// ─── Service Countdown ────────────────────────────────────────────────────────

function ServiceCountdown({ targetTime }: { targetTime: string | null }) {
  const [timeLeft, setTimeLeft] = useState<string>('--:--');

  useEffect(() => {
    if (!targetTime) return;
    const interval = setInterval(() => {
      const now = new Date().getTime();
      const target = new Date(targetTime).getTime();
      const diff = target - now;
      if (diff <= 0) { setTimeLeft('LIVE'); return; }
      const m = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const s = Math.floor((diff % (1000 * 60)) / 1000);
      setTimeLeft(`${m}:${s < 10 ? '0' + s : s}`);
    }, 1000);
    return () => clearInterval(interval);
  }, [targetTime]);

  return (
    <div className="font-mono font-bold text-[length:calc(20px*var(--mx-text,1))] tabular-nums text-[#35E1E5]">
      {timeLeft}
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

export default function MatrixView({
  initialShowTeams,
  hideControls = false,
  initialServiceCount = 4,
  showSpecials: initialShowSpecials = true,
  hideParkedSections: initialHideParkedSections = false,
  splitSpecials: initialSplitSpecials = false,
  isBroadcast = false,
  displayKey,
  sizing: initialSizing,
}: MatrixViewProps) {
  const [sizing, setSizing] = useState<DisplaySizing>(initialSizing ?? DEFAULT_SIZING);
  const [serviceCount, setServiceCount] = useState<number>(initialServiceCount);
  const [showSpecials, setShowSpecials] = useState<boolean>(initialShowSpecials);
  const [hideParkedSections, setHideParkedSections] = useState<boolean>(
    initialHideParkedSections,
  );
  const [splitSpecials, setSplitSpecials] = useState<boolean>(initialSplitSpecials);
  const [plans, setPlans] = useState<DashboardPlan[]>([]);
  const [specialPlans, setSpecialPlans] = useState<SpecialPlan[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [ignoredPositions, setIgnoredPositions] = useState<Record<string, boolean>>({});
  const [showTeams, setShowTeams] = useState<TeamVisibilityState>(
    initialShowTeams || {
      vocalists: true,
      rhythm: true,
      tech: true,
      safety: true,
      orchestra: false,
      additionalSeating: false,
    }
  );
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(!hideControls);
  const [lastSynced, setLastSynced] = useState<string>('');
  const [isRefreshing, setIsRefreshing] = useState(false);

  const TEAM_COLUMNS: Record<string, { left: string[]; right: string[] }> = {
    vocalists: {
      left: ['RF1', 'RF2', 'RF3', 'RF4', 'RF5', 'RF6'],
      right: ['RF7', 'RF8', 'RF9', 'RF10', 'RF11'],
    },
    rhythm: {
      left: ['DRM', 'Bass', 'EG1', 'EG2'],
      right: ['AG', 'Keys', 'PNO'],
    },
    tech: {
      left: ['DIR', 'PTZ', 'C3', 'C4'],
      right: ['CG1', 'CG2', 'FOH', 'AFV'],
    },
    safety: {
      left: ['S1', 'S2', 'S3'],
      right: ['S4', 'S5', 'S6'],
    },
  };

  // First name + last name only. PCO full names carry nicknames — `Jordan "JD"
  // Mathis`, `Bill (Billy) Jones` — and taking every token's first character
  // turned those into `J"` or `B(`. Drop the nickname and any suffix, then use
  // the first and last real name parts.
  const NAME_SUFFIXES = /^(jr|sr|ii|iii|iv|v)\.?$/i;

  const getInitials = (name: string) => {
    if (!name) return '';
    const parts = name
      .replace(/\([^)]*\)/g, ' ')          // (Billy)
      .replace(/["'“”‘’][^"'“”‘’]*["'“”‘’]/g, ' ') // "JD"
      .split(/\s+/)
      .map((p) => p.replace(/[^A-Za-z]/g, ''))
      .filter((p) => p && !NAME_SUFFIXES.test(p));

    if (!parts.length) return '';
    const first = parts[0][0];
    const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
    return (first + last).toUpperCase();
  };

  const formatName = (n: string) => {
    const p = n.trim().split(' ');
    return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : n;
  };

  const shortenTitle = (t: string) =>
    t
      .replace(/Announcement Video/gi, 'Video')
      .replace(/Pastor Led Prayer/gi, 'Prayer')
      .replace(/Sermon Bumper/gi, 'Bumper')
      .replace(/Message/gi, 'Sermon');

  const isPlaceholderSong = (t: string) =>
    ['SONG 1', 'SONG 2', 'SONG 3', 'SONG 4', 'SONG 5'].includes(
      t.toUpperCase().trim()
    );

  useEffect(() => {
    const syncData = async () => {
      try {
        const [sundayData, settings] = await Promise.all([
          fetchMatrixPlans(serviceCount),
          getIgnoredSettings(),
        ]);
        setPlans(sundayData);
        setIgnoredPositions(settings);
        if (showSpecials) {
          setSpecialPlans(await fetchSpecialPlans());
        }
        setLastSynced(
          new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
        );
        setIsRefreshing(true);
        setTimeout(() => setIsRefreshing(false), 1500);
      } catch (e) {
        console.error(e);
      } finally {
        setIsLoading(false);
      }
    };

    // Random jitter so multiple open displays don't all hit the cache at once
    const jitter = Math.random() * 4000;
    let interval: ReturnType<typeof setInterval>;
    const startup = setTimeout(() => {
      syncData();
      interval = setInterval(syncData, 60_000);
    }, jitter);

    return () => {
      clearTimeout(startup);
      clearInterval(interval);
    };
  }, [serviceCount, showSpecials]);

  // Live config edits from /matrix/admin — reconfigure this display instantly.
  // Only for configured displays: on /matrix there is no displayKey and the
  // operator's own checkbox toggles must never be overwritten.
  useEffect(() => {
    if (!displayKey) return;

    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });

      socket.on('matrix:displays-update', (cfg: DisplayConfig) => {
        const display = cfg?.[displayKey];
        if (!display) return; // this destination was deleted — leave the screen as-is
        setShowTeams({ ...display.teams });
        setServiceCount(display.serviceCount);
        setShowSpecials(display.showSpecials);
        setHideParkedSections(display.hideParkedSections);
        setSplitSpecials(display.splitSpecials);
        if (display.sizing) setSizing(display.sizing);
      });

      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, [displayKey]);

  const renderGroupedSetlist = (items: PlanItem[]) => {
    if (!items?.length) return [];
    const rows: React.ReactNode[] = [];
    let currentGroup: string[] = [];

    const flushGroup = () => {
      if (!currentGroup.length) return;
      const combined = currentGroup.join(' | ');
      rows.push(
        <div
          key={combined + rows.length}
          className={`text-[length:calc(14px*var(--mx-text,1))] ${BRAND_THEME.layout.setlistSlotHeight} font-bold leading-tight px-1.5 py-0.5 rounded italic opacity-60 flex items-center text-[#CECBC6]`}
        >
          {combined}
        </div>
      );
      currentGroup = [];
    };

    items.forEach((item, idx) => {
      const title = shortenTitle(item.title);
      const isPl = isPlaceholderSong(item.title);
      const isSong = item.type === 'song' || isPl;

      if (isSong) {
        flushGroup();
        rows.push(
          <div
            key={item.id}
            className={`${BRAND_THEME.typography.setlist} ${BRAND_THEME.layout.setlistSlotHeight} font-bold leading-tight px-2 py-0.5 rounded flex items-center justify-between border shadow-sm ${
              isPl
                ? 'animate-song-pulse bg-[#E5B429] text-[#10313A] border-yellow-700'
                : 'bg-[#57AAC1] text-[#10313A] border-blue-800'
            }`}
          >
            <span className="truncate uppercase flex-1">{title}</span>
            {item.songLeader && (
              <div className="flex flex-col items-center shrink-0 ml-2 gap-0.5">
                <div className="w-[calc(36px*var(--mx-text,1))] h-[calc(36px*var(--mx-text,1))] rounded-full border border-white/30 flex items-center justify-center bg-[#10313A]/50 shadow-inner">
                  <span className="text-[length:calc(13px*var(--mx-text,1))] font-black leading-none text-white">
                    {getInitials(item.songLeader)}
                  </span>
                </div>
                {item.songLeaderRole && (
                  <span className="text-[length:calc(8px*var(--mx-text,1))] font-bold text-white/50 uppercase tracking-tighter leading-none">
                    {item.songLeaderRole}
                  </span>
                )}
              </div>
            )}
            {/* The overflow room's leader for the same song — amber to read as a
                different room at a glance, never mistaken for the main stage. */}
            {item.additionalSeatingLeader && (
              <div className="flex flex-col items-center shrink-0 ml-1 gap-0.5">
                <div className="w-[calc(36px*var(--mx-text,1))] h-[calc(36px*var(--mx-text,1))] rounded-full border border-amber-400/60 flex items-center justify-center bg-[#10313A]/50 shadow-inner">
                  <span className="text-[length:calc(13px*var(--mx-text,1))] font-black leading-none text-amber-300">
                    {getInitials(item.additionalSeatingLeader)}
                  </span>
                </div>
              </div>
            )}
          </div>
        );
      } else {
        currentGroup.push(title);
        if (
          idx === items.length - 1 ||
          items[idx + 1].type === 'song' ||
          isPlaceholderSong(items[idx + 1].title)
        )
          flushGroup();
      }
    });

    return rows;
  };

  const renderMember = (pId: string, team: TeamCategory, pos: string) => {
    const person = team?.members?.find((m: TeamMember) => {
      const rawPcoName = (m.position || '').toUpperCase().trim();
      const mappedPcoName = POSITION_ALIASES[rawPcoName] || rawPcoName;
      const cleanM = mappedPcoName.replace(/\s/g, '');
      const cleanP = pos.toUpperCase().replace(/\s/g, '');
      if (rawPcoName.match(/(RF\d+|S\d+)/i)?.[0]?.toUpperCase() === pos.toUpperCase())
        return true;
      return cleanM === cleanP;
    });

    const isIgnored = !!ignoredPositions[`${pId}-${pos}`];
    const shouldAlert = !person && !isIgnored;

    return (
      <div
        key={pos}
        className={`px-2 py-1 rounded flex items-center gap-2 border transition-all ${BRAND_THEME.layout.rosterSlotHeight} ${
          shouldAlert
            ? 'bg-[#840639] animate-song-pulse border-black shadow-md'
            : 'border-transparent bg-black/10'
        }`}
      >
        <span className="text-[length:calc(11px*var(--mx-text,1))] font-black w-[calc(36px*var(--mx-text,1))] text-slate-400 border-r border-white/10 mr-1 uppercase shrink-0">
          {pos}
        </span>
        <div className="flex-1 min-w-0 flex items-center gap-1.5">
          {person ? (
            <>
              <span
                className={`w-3 h-3 rounded-full shrink-0 ${
                  person.status === 'C' ? 'bg-green-500' : 'bg-yellow-400'
                }`}
              />
              <span
                className={`${BRAND_THEME.typography.name} font-black truncate text-white leading-none`}
              >
                {formatName(person.name)}
              </span>
              {!person.notificationsSent && (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#E5B429"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="shrink-0"
                >
                  <rect width="20" height="16" x="2" y="4" rx="2" />
                  <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
                </svg>
              )}
            </>
          ) : (
            <span
              className={`font-black italic text-[length:calc(11px*var(--mx-text,1))] tracking-widest ${
                shouldAlert ? 'text-white opacity-100' : 'text-slate-700 opacity-30'
              }`}
            >
              OPEN
            </span>
          )}
        </div>
      </div>
    );
  };

  const renderTeamSection = (
    pId: string,
    team: TeamCategory,
    title: string,
    tType: string
  ) => {
    if (!team) return null;
    const cols = TEAM_COLUMNS[tType];

    // Dynamic rendering for teams without fixed position slots
    if (!cols) {
      return (
        <div className="mb-2">
          <h4 className="text-[length:calc(10px*var(--mx-text,1))] font-black uppercase text-[#CECBC6] border-b border-white/10 mb-1">
            {title}
          </h4>
          <div className="flex flex-col gap-1">
            {team.members.length === 0 ? (
              <div className="px-2 text-[length:calc(11px*var(--mx-text,1))] text-slate-700 italic">None scheduled</div>
            ) : (
              team.members.map((m: TeamMember) => (
                <div
                  key={m.id}
                  className={`px-2 py-1 rounded flex items-center gap-2 border-transparent border bg-black/10 ${BRAND_THEME.layout.rosterSlotHeight}`}
                >
                  <span className="text-[length:calc(11px*var(--mx-text,1))] font-black w-16 text-slate-400 border-r border-white/10 mr-1 uppercase shrink-0 truncate">
                    {m.position}
                  </span>
                  <span className={`w-3 h-3 rounded-full shrink-0 ${m.status === 'C' ? 'bg-green-500' : 'bg-yellow-400'}`} />
                  <span className={`${BRAND_THEME.typography.name} font-black truncate text-white leading-none`}>
                    {formatName(m.name)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      );
    }

    const isSingleCol = isBroadcast && (tType === 'tech' || tType === 'safety');

    return (
      <div className="mb-2">
        <h4 className="text-[length:calc(10px*var(--mx-text,1))] font-black uppercase text-[#CECBC6] border-b border-white/10 mb-1">
          {title}
        </h4>
        <div className={`grid gap-1 ${isSingleCol ? 'grid-cols-1' : 'grid-cols-2'}`}>
          {isSingleCol ? (
            <div className="flex flex-col gap-1">
              {[...cols.left, ...cols.right].map((pos) =>
                renderMember(pId, team, pos)
              )}
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                {cols.left.map((pos) => renderMember(pId, team, pos))}
              </div>
              <div className="flex flex-col gap-1">
                {cols.right.map((pos) => renderMember(pId, team, pos))}
              </div>
            </>
          )}
        </div>
      </div>
    );
  };

  /**
   * One Choir / Specials column.
   *
   * Factored out so the split layout can render two of these side by side from
   * the same markup — the only difference between the columns is which plans
   * they are handed.
   */
  // One column of everything, or Choir Rehearsal split off from the rest.
  const { primary: primarySpecials, secondary: secondarySpecials } =
    splitSpecialPlans(specialPlans);
  const specialsColumns: SpecialPlan[][] = splitSpecials
    ? [primarySpecials, secondarySpecials]
    : [specialPlans];

  const renderSpecialsColumn = (plans: SpecialPlan[], columnKey: string) => (
    <div
      key={columnKey}
      className="flex flex-col h-full min-h-0 overflow-hidden gap-2"
    >
              {plans.map((sp: SpecialPlan, i: number) => {
                // Resolved once: the empty state has to reflect what is actually
                // shown, or a plan whose every section is parked renders as a
                // blank card with no explanation.
                const visibleItems = hideParkedSections
                  ? stripParkedSections(sp.items ?? [])
                  : (sp.items ?? []);
                const parkedAll = !!sp.items?.length && visibleItems.length === 0;

                return (
                <div
                  key={sp.id}
                  style={{
                    flex: i === plans.length - 1 ? '1 1 auto' : '0 1 auto',
                    // A floor, not a ceiling. Flex shrinks each card in
                    // proportion to its content, so an overlong Choir Rehearsal
                    // plan would squeeze every card below it down to its header
                    // bar. This keeps a header plus a couple of rows visible on
                    // every card, and the long one takes whatever is left over
                    // and scrolls inside it. A ceiling would instead strand
                    // empty space whenever the other cards are short.
                    minHeight: SPECIAL_CARD_MIN_PX,
                  }}
                  className="flex flex-col min-h-0 overflow-hidden p-2 rounded border-2 bg-[#10313A]/60 border-[#225262]/40"
                >
                  {/* flex-wrap, not truncate: in a narrow specials column a long
                      label drops the date to its own line rather than clipping. */}
                  <div className="flex flex-wrap justify-between items-baseline gap-x-2 mb-2 border-b border-[#35E1E5]/30 pb-1 shrink-0">
                    <h4 className="text-[length:calc(19px*var(--mx-text,1))] font-black uppercase text-[#35E1E5] tracking-wide leading-tight">
                      {sp.label}
                    </h4>
                    <span className="text-[length:calc(19px*var(--mx-text,1))] font-black text-[#35E1E5] shrink-0">
                      {sp?.date || 'TBD'}
                    </span>
                  </div>
                  <AutoScroll
                    enabled={hideControls}
                    className="min-h-0 overflow-y-auto flex flex-col gap-1"
                  >
                    {!sp?.exists ? (
                      <div className="bg-[#E5B429] text-black p-2 rounded font-black text-[length:calc(30px*var(--mx-text,1))] text-center mt-4">
                        NO PLAN
                      </div>
                    ) : parkedAll ? (
                      <div className="text-slate-500 text-[length:calc(11px*var(--mx-text,1))] font-bold text-center mt-4 uppercase tracking-widest leading-snug">
                        Nothing for this week
                      </div>
                    ) : !visibleItems.length ? (
                      <div className="bg-[#E5B429] text-black p-2 rounded font-black text-[length:calc(30px*var(--mx-text,1))] text-center mt-4 uppercase">
                        Blank
                      </div>
                    ) : (
                      visibleItems.map((item, j: number) =>
                        item?.type === 'header' ? (
                          <div
                            key={j}
                            className="text-[length:calc(12px*var(--mx-text,1))] font-black text-[#E5B429] uppercase mt-3 mb-1 border-b border-white/10 pb-0.5 tracking-widest"
                          >
                            {item?.title || 'UNTITLED HEADER'}
                          </div>
                        ) : (
                          <div
                            key={j}
                            className={`text-[length:calc(12px*var(--mx-text,1))] font-bold px-2 py-1 rounded border border-blue-900/30 bg-[#225262]/50 text-white truncate ${
                              isPlaceholderSong(item?.title || '')
                                ? 'animate-song-pulse'
                                : ''
                            }`}
                          >
                            {item?.title?.toUpperCase() || 'UNTITLED'}
                          </div>
                        )
                      )
                    )}
                  </AutoScroll>
                </div>
                );
              })}
    </div>
  );

  return (
    /* h-[100dvh] rather than flex-1: the body is `min-h-full`, so its height is
       content-driven and a tall card could grow the document and carry DECLINED
       and BLOCKOUTS below the bottom of the screen. Pinning the view to the
       viewport makes that impossible — every region below is sized as a share of
       this box and scrolls inside it. dvh, not vh, so a mobile URL bar doesn't
       leave the last rows under the fold. */
    <div
      className="min-h-0 bg-[#090C0F] p-2 flex flex-col overflow-hidden text-white font-poppins"
      style={{
        // Overall scale: CSS zoom shrinks/grows everything together. Zoom also
        // multiplies this box's own height, so divide it back out to keep the
        // view exactly one screen tall (the no-spill guarantee above).
        zoom: sizing.zoom / 100,
        height: `calc(100dvh / ${sizing.zoom / 100})`,
        maxHeight: `calc(100dvh / ${sizing.zoom / 100})`,
        // Every text size below is calc(Npx * --mx-text).
        ['--mx-text' as string]: sizing.text / 100,
      }}
    >
      <style>{`
        @keyframes song-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.6; } }
        .animate-song-pulse { animation: song-pulse 10s ease-in-out infinite; }
        @keyframes card-refresh {
          0%   { border-color: rgba(53,225,229,0.7); box-shadow: 0 0 10px rgba(53,225,229,0.15); }
          100% { border-color: rgba(34,82,98,0.4);   box-shadow: none; }
        }
        .card-refreshing { animation: card-refresh 1.5s ease-out forwards; }
        .font-larken { font-family: var(--font-larken), serif; }
        .font-poppins { font-family: var(--font-poppins), sans-serif; }
        ::-webkit-scrollbar { display: none !important; }
      `}</style>

      {/* Kiosk-mode sync timestamp — barely visible, bottom-right corner */}
      {hideControls && lastSynced && (
        <div className="fixed bottom-2 right-3 text-[length:calc(9px*var(--mx-text,1))] text-white/10 font-mono pointer-events-none select-none z-10">
          ↻ {lastSynced}
        </div>
      )}

      {/* Settings gear toggle */}
      {!hideControls && (
        <button
          onClick={() => setIsSettingsOpen(!isSettingsOpen)}
          className="fixed top-14 right-4 z-[100] p-2 rounded-full bg-black/20 hover:bg-black/40 text-white/50 hover:text-white transition-all border border-white/10"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
      )}

      {/* Collapsible header bar */}
      <div
        className={`transition-all duration-500 overflow-hidden ${
          isSettingsOpen && !hideControls
            ? 'max-h-24 opacity-100 mb-2'
            : 'max-h-0 opacity-0 mb-0'
        }`}
      >
        <div className="flex items-center justify-between p-2 rounded bg-[#10313A] border border-[#225262]">
          <div className="flex items-center gap-4">
            <div className="h-10 w-10 relative">
              <Image
                src="/DARK_MODE_LOGO.png"
                alt="FBC"
                fill
                sizes="40px"
                className="object-contain"
              />
            </div>
            <h2 className="text-xl font-black uppercase font-larken">Matrix</h2>
            {lastSynced && (
              <span className="text-[length:calc(9px*var(--mx-text,1))] text-slate-600 font-mono select-none">
                ↻ {lastSynced}
              </span>
            )}
          </div>
          <div className="flex items-center gap-4 text-[length:calc(10px*var(--mx-text,1))] font-black uppercase">
            {Object.keys(showTeams).map((t) => (
              <label key={t} className="flex items-center gap-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showTeams[t]}
                  onChange={() => setShowTeams((p) => ({ ...p, [t]: !p[t] }))}
                  className="accent-white"
                />
                {t}
              </label>
            ))}
            {/* Mirrors the Command Center's "This Week Only" box, so the
                operator screen can preview the setting without editing a
                configured display. */}
            {showSpecials && (
              <label
                className="flex items-center gap-1 cursor-pointer"
                title="Hide FUTURE WEEKS / FOR CONSIDERATION / CHRISTMAS and the songs under them"
              >
                <input
                  type="checkbox"
                  checked={hideParkedSections}
                  onChange={() => setHideParkedSections((v) => !v)}
                  className="accent-white"
                />
                THIS WEEK ONLY
              </label>
            )}
            {showSpecials && (
              <label
                className="flex items-center gap-1 cursor-pointer"
                title="Choir Rehearsal in its own column, the other choirs in a second"
              >
                <input
                  type="checkbox"
                  checked={splitSpecials}
                  onChange={() => setSplitSpecials((v) => !v)}
                  className="accent-white"
                />
                2 SPECIALS COLS
              </label>
            )}
            <select
              value={serviceCount}
              onChange={(e) => setServiceCount(Number(e.target.value))}
              className="bg-black border border-white/20 p-1 rounded"
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n} SERVICES
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {isLoading ? (
        <div className="flex-1 flex items-center justify-center font-black animate-pulse uppercase text-2xl font-larken">
          SYNCING...
        </div>
      ) : (
        <div
          className="flex-1 grid gap-2 overflow-hidden"
          style={{
            // Specials tracks are 0.5fr against each week's 1fr, so adding a
            // second one narrows every week by about a tenth (4+0.5 → 4+1
            // total tracks) rather than costing a week off the screen.
            // Specials width is per-display (Command Center), as a share of one
            // service column; minmax(0, …) lets columns narrow past their content.
            gridTemplateColumns: showSpecials
              ? `repeat(${serviceCount}, minmax(0, 1fr))` +
                ` minmax(0, ${sizing.specialsWidth / 100}fr)`.repeat(splitSpecials ? 2 : 1)
              : `repeat(${serviceCount}, minmax(0, 1fr))`,
            // Without this the single implicit row is auto-sized: it grows to
            // the tallest card's content and the column spills off the bottom
            // of the screen. minmax(0, 1fr) pins the row to the grid's own
            // height, which is what makes the cards below scroll instead.
            gridTemplateRows: 'minmax(0, 1fr)',
          }}
        >
          {/* Plan cards */}
          {plans.map((p: DashboardPlan) => (
            <div
              key={p.id}
              className={`rounded border-2 bg-[#10313A]/30 flex flex-col h-full min-h-0 overflow-hidden shadow-lg ${isRefreshing ? 'card-refreshing' : 'border-[#225262]/40'}`}
            >
              <div
                className={`p-2 border-b-2 flex justify-between items-center ${
                  p.isComplete ? 'bg-[#10313A]' : 'bg-[#35E1E5] text-black'
                }`}
              >
                <h3 className="font-black font-larken text-[length:calc(20px*var(--mx-text,1))] uppercase tracking-tighter">
                  {p.date}
                </h3>
                <ServiceCountdown targetTime={p.startTime} />
              </div>

              <div className="p-2 flex-1 min-h-0 flex flex-col">
                {/* Setlist + rosters share one scrolling region. Turning the
                    choir / orchestra / add'l-seating sections on used to grow
                    the card body past the screen and carry DECLINED and
                    BLOCKOUTS off with it; now only this region moves, and on a
                    kiosk display it drifts on its own so nothing stays hidden. */}
                <AutoScroll
                  enabled={hideControls}
                  className="flex-1 min-h-0 overflow-y-auto flex flex-col"
                >
                {/* Setlist */}
                {/* h-[400px] is the target, not a floor: on a zoomed-in or short
                    screen the setlist shrinks toward min-h so the DECLINED and
                    BLOCKOUTS blocks below stay on the card. The song list inside
                    scrolls, so nothing is lost when it compresses. */}
                <div
                  className="bg-black/40 p-2 rounded border border-white/5 min-h-[140px] flex flex-col shrink mb-3 overflow-hidden"
                  style={{ height: sizing.setlistHeight }}
                >
                  <span className="font-black text-[length:calc(14px*var(--mx-text,1))] block truncate text-white leading-tight">
                    {p.title}
                  </span>
                  <span className="text-[length:calc(10px*var(--mx-text,1))] font-bold text-slate-500 block mb-2 uppercase tracking-widest">
                    {p.series}
                  </span>
                  <AutoScroll
                    enabled={hideControls}
                    className="flex-1 overflow-y-auto space-y-1 border-l-2 border-white/10 pl-2"
                  >
                    {renderGroupedSetlist(p.items)}
                  </AutoScroll>
                </div>

                {/* Rosters */}
                <div className="flex flex-col gap-1">
                  {showTeams.vocalists &&
                    renderTeamSection(p.id, p.teams.vocalists, 'VOCALISTS', 'vocalists')}
                  {showTeams.rhythm &&
                    renderTeamSection(p.id, p.teams.rhythm, 'BAND', 'rhythm')}
                  {showTeams.tech &&
                    renderTeamSection(p.id, p.teams.tech, 'TECH', 'tech')}
                  {showTeams.safety &&
                    renderTeamSection(p.id, p.teams.safety, 'SAFETY', 'safety')}
                  {showTeams.additionalSeating &&
                    renderTeamSection(p.id, p.teams.additionalSeating, 'ADD\'L SEATING', 'additionalSeating')}
                </div>
                </AutoScroll>

                {/* Declined + Blockouts — pinned below the scrolling region so
                    they hold the bottom of the card no matter how tall the
                    roster gets. Capped at 45% of the card and self-scrolling in
                    the rare case that both lists are long. */}
                <AutoScroll
                  enabled={hideControls}
                  className="shrink-0 max-h-[45%] overflow-y-auto pt-3 space-y-2"
                >
                  {p.declined.length > 0 && (
                    <div className="bg-red-900/20 p-2 rounded border border-red-500/30">
                      <span className="text-[length:calc(13px*var(--mx-text,1))] font-black text-red-500 block mb-1 uppercase tracking-widest">
                        DECLINED
                      </span>
                      <div className="flex flex-wrap gap-1">
                        {p.declined.map((d) => (
                          <span
                            key={d.id}
                            className="bg-red-950/60 px-1.5 py-0.5 rounded text-[length:calc(18px*var(--mx-text,1))] font-bold text-red-400"
                          >
                            <span className="line-through">{formatName(d.name)}</span>
                            <span className="text-[length:calc(13px*var(--mx-text,1))] opacity-60 ml-1">
                              {abbreviatePosition(d.position)}
                            </span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {p.blockouts && p.blockouts.length > 0 && (
                    <div className="bg-slate-800/40 p-2 rounded border border-slate-700">
                      <span className="text-[length:calc(13px*var(--mx-text,1))] font-black text-slate-200 block mb-1 uppercase tracking-widest">
                        BLOCKOUTS
                      </span>
                      <div className="flex flex-wrap gap-1">
                        {p.blockouts.map((name) => (
                          <span
                            key={name}
                            className="bg-slate-700 px-1.5 py-0.5 rounded text-[length:calc(18px*var(--mx-text,1))] font-bold opacity-60"
                          >
                            {formatName(name)}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </AutoScroll>
              </div>
            </div>
          ))}

          {/* Specials column. Every card but the last hugs its own content
              (flex-basis auto, no grow) and sits directly under the one above,
              so adding or cutting a song slides the cards below it up or down.
              The last card grows into whatever room is left so the column ends
              flush with the plan cards beside it. When the plans together are
              taller than the screen, the cards shrink and each list scrolls. */}
          {/* Specials. One column normally; with splitSpecials on, Choir
              Rehearsal takes a column of its own and the remaining choirs share
              the second, so no week has to be dropped to make room. */}
          {showSpecials &&
            specialsColumns.map((col, idx) =>
              renderSpecialsColumn(col, idx === 0 ? 'specials-primary' : 'specials-secondary'),
            )}
        </div>
      )}
    </div>
  );
}
