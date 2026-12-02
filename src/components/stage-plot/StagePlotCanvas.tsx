'use client';

import {
  useState,
  useEffect,
  useMemo,
  useRef,
  useCallback,
  useLayoutEffect,
} from 'react';
import type { StagePositions, PuckPosition, StageAsset, StageTextLabel, StageObjectChoice } from '@/lib/stage-positions';
import type { PcoPlanItem } from '@/lib/pco';
import { DEFAULT_UI_CONFIG, type StageUiConfig, type PeopleUiConfig, type UiConfig } from '@/config/uiDefaults';
import {
  saveScene,
  migrateDefaultScene,
  saveVocalTemplate,
  selectPcoItem,
  setActiveScene,
  updateAssets,
  updateTextLabels,
  getStagePositions,
  loadStageMembersAction,
} from '@/app/actions/stage';

// ─── SSC socket payload ───────────────────────────────────────────────────────

interface SscUpdate {
  receiverIp: string;
  channel: 1 | 2;
  mute: boolean | null;
  battery: number | null;
  signal: number | null;
  txName: string | null;
  txConnected: boolean;
  af?: number | null;
  batteryLifetime?: number | null;
  frequency?: number | null;
}

interface SceneChangePayload {
  sceneId: string;
  defaultPositions: Record<string, PuckPosition>;
  scenePositions:   Record<string, PuckPosition>;
}

// ─── Stage constants ───────────────────────────────────────────────────────────

const STAGE_W = 1920;
const STAGE_H = 1080;

// Card dimensions (rounded-rect puck)
const BOX    = 120; // width & horizontal drag unit
const PUCK_H =  88; // card height

const GRID = 20;

const STAGING_X    =  40;
const STAGING_Y    =  24;
const STAGING_COLS =  12;
const STAGING_GAP  = BOX    + 16; // horizontal spacing between cards
const STAGING_VGAP = PUCK_H + 14; // vertical spacing between card rows

const LEGACY_POSITIONS_KEY = 'stage-plot-positions-v2';

// ─── Vocalist layout templates ─────────────────────────────────────────────────
// Each "X Front" template has three rows: FRONTLINE → BGV_MIDDLE → BGV_BACK.
// Vocalists are sorted by RF number and filled row-by-row, overflowing onto
// the next row. The trailing _N suffix lets each frontline size have its own
// middle/back layout (since balance shifts when fewer pucks are up front).
// Coordinates are top-left of each puck in stage space (1920×1080), grid-snapped.

// 5 Front
const FRONTLINE_5  = [{ x: 460, y: 540 }, { x: 680, y: 540 }, { x: 900, y: 540 }, { x: 1120, y: 540 }, { x: 1340, y: 540 }];
const BGV_MIDDLE_5 = [{ x: 400, y: 360 }, { x: 700, y: 360 }, { x: 1000, y: 360 }, { x: 1300, y: 360 }];
const BGV_BACK_5   = [{ x: 400, y: 180 }, { x: 700, y: 180 }, { x: 1000, y: 180 }, { x: 1300, y: 180 }];

// 4 Front
const FRONTLINE_4  = [{ x: 1380, y: 540 }, { x: 1080, y: 540 }, { x: 1020, y: 540 }, { x: 1240, y: 540 }];
const BGV_MIDDLE_4 = [{ x: 400, y: 360 }, { x: 700, y: 360 }, { x: 1000, y: 360 }, { x: 1300, y: 360 }];
const BGV_BACK_4   = [{ x: 400, y: 180 }, { x: 700, y: 180 }, { x: 1000, y: 180 }, { x: 1300, y: 180 }];

// 3 Front
const FRONTLINE_3  = [{ x: 680, y: 540 }, { x: 900, y: 540 }, { x: 1120, y: 540 }];
const BGV_MIDDLE_3 = [{ x: 400, y: 360 }, { x: 700, y: 360 }, { x: 1000, y: 360 }, { x: 1300, y: 360 }];
const BGV_BACK_3   = [{ x: 400, y: 180 }, { x: 700, y: 180 }, { x: 1000, y: 180 }, { x: 1300, y: 180 }];

// Split L/R — vocalists stack down each side, alternating L→R by RF order.
const SPLIT_LEFT  = [{ x: 200, y: 220 }, { x: 200, y: 360 }, { x: 200, y: 500 }, { x: 200, y: 640 }, { x: 200, y: 780 }, { x: 200, y: 920 }];
const SPLIT_RIGHT = [{ x: 1620, y: 220 }, { x: 1620, y: 360 }, { x: 1620, y: 500 }, { x: 1620, y: 640 }, { x: 1620, y: 780 }, { x: 1620, y: 920 }];

interface VocalTemplate {
  id:        string;
  label:     string;
  saveLabel: string;
}

function rfNumber(m: StageMember): number {
  const n = parseInt((m.micAssignment ?? '').replace(/[^\d]/g, ''), 10);
  return Number.isFinite(n) ? n : 999;
}

/**
 * Built-in fallback slot list per template id, used until the user saves their
 * own. Returns a flat array — vocalists sorted by RF order get placed at slot[i].
 */
function getDefaultSlots(templateId: string): Pos[] {
  switch (templateId) {
    case '5front': return [...FRONTLINE_5, ...BGV_MIDDLE_5, ...BGV_BACK_5];
    case '4front': return [...FRONTLINE_4, ...BGV_MIDDLE_4, ...BGV_BACK_4];
    case '3front': return [...FRONTLINE_3, ...BGV_MIDDLE_3, ...BGV_BACK_3];
    case 'split': {
      const out: Pos[] = [];
      const max = Math.max(SPLIT_LEFT.length, SPLIT_RIGHT.length);
      for (let i = 0; i < max; i++) {
        if (SPLIT_LEFT[i])  out.push(SPLIT_LEFT[i]!);
        if (SPLIT_RIGHT[i]) out.push(SPLIT_RIGHT[i]!);
      }
      return out;
    }
    default: return [];
  }
}

const VOCAL_TEMPLATES: VocalTemplate[] = [
  { id: '5front', label: '5 Front',   saveLabel: 'Save 5'     },
  { id: '4front', label: '4 Front',   saveLabel: 'Save 4'     },
  { id: '3front', label: '3 Front',   saveLabel: 'Save 3'     },
  { id: 'split',  label: 'Split L/R', saveLabel: 'Save Split' },
];

// ─── Types ────────────────────────────────────────────────────────────────────

type Pos       = { x: number; y: number };
type Positions = Record<string, Pos>;

export interface MemberRole {
  position: string;
  team: 'Vocalists' | 'Band';
}

export interface StageMember {
  id: string;
  name: string;
  position: string;
  team: 'Vocalists' | 'Band';
  micAssignment: string | null;
  /**
   * Roles this person fills beyond their primary one, populated by
   * mergeDuplicateRoles() when PCO schedules the same person on more than one
   * team (e.g. a frontline vocalist also playing acoustic).
   */
  extraRoles?: MemberRole[];
}

// ─── MJPEG background ──────────────────────────────────────────────────────────

/** How often the live stream connection is recycled to bound memory growth. */
const STREAM_RECYCLE_MS = 10 * 60 * 1000;
/** Delay before retrying after the stream errors out. */
const STREAM_RETRY_MS   = 4_000;

/**
 * Camera background for the stage kiosks.
 *
 * An MJPEG endpoint is a single HTTP response that never ends, so a plain
 * `<img src={stream}>` has two failure modes on a screen that runs all day:
 * the decoded-frame buffer grows for as long as the connection lives, and if the
 * camera or the network hiccups the `<img>` goes to its broken state and never
 * retries — which is the display that "goes away" after a while.
 *
 * This keeps two stacked <img> layers and hands over between them: the standby
 * layer is given a fresh cache-busted URL, and only once it has decoded its
 * first frame (`onLoad`) does it become visible and the outgoing layer get its
 * `src` cleared, which aborts that connection and releases its buffers. The swap
 * is frame-accurate so nothing blinks. Errors trigger the same handover on a
 * short retry timer, so the picture heals itself instead of staying broken.
 *
 * Key this on `src` — a different stream URL means starting over from scratch.
 */
function StreamBackground({ src, style }: { src: string; style: React.CSSProperties }) {
  // Each layer holds the URL it should load ('' = idle/disconnected).
  const [layers, setLayers]   = useState<[string, string]>([src, '']);
  const [visible, setVisible] = useState<0 | 1>(0);
  const visibleRef            = useRef<0 | 1>(0);
  const generationRef         = useRef(0);
  const timerRef              = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { visibleRef.current = visible; }, [visible]);

  // Point the standby layer at a fresh connection. It stays invisible until its
  // onLoad fires, so a failed reconnect never blanks the picture on screen.
  const reconnect = useCallback(() => {
    const standby = visibleRef.current === 0 ? 1 : 0;
    const gen     = ++generationRef.current;
    const sep     = src.includes('?') ? '&' : '?';
    setLayers(prev => {
      const next: [string, string] = [prev[0], prev[1]];
      next[standby] = `${src}${sep}_r=${gen}`;
      return next;
    });
  }, [src]);

  // Scheduled recycle — bounds how long any one connection (and its buffers) lives.
  useEffect(() => {
    const id = setInterval(reconnect, STREAM_RECYCLE_MS);
    return () => clearInterval(id);
  }, [reconnect]);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const handleLoad = (idx: 0 | 1) => {
    if (idx === visibleRef.current) return; // already the live layer
    visibleRef.current = idx;
    setVisible(idx);
    // Drop the old connection now that its replacement is showing frames.
    setLayers(prev => {
      const next: [string, string] = [prev[0], prev[1]];
      next[idx === 0 ? 1 : 0] = '';
      return next;
    });
  };

  const handleError = (idx: 0 | 1) => {
    // Only the live layer failing is worth reacting to immediately; a standby
    // that fails just means this reconnect attempt lost, so retry either way.
    if (timerRef.current) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (idx !== visibleRef.current) {
        // Clear the dead standby so we don't leave a broken request hanging.
        setLayers(prev => {
          const next: [string, string] = [prev[0], prev[1]];
          next[idx] = '';
          return next;
        });
      }
      reconnect();
    }, STREAM_RETRY_MS);
  };

  return (
    <>
      {([0, 1] as const).map(idx => (
        layers[idx]
          // eslint-disable-next-line @next/next/no-img-element
          ? <img
              key={layers[idx]}
              src={layers[idx]}
              alt=""
              draggable={false}
              onLoad={() => handleLoad(idx)}
              onError={() => handleError(idx)}
              style={{ ...style, opacity: visible === idx ? 1 : 0 }}
            />
          : null
      ))}
    </>
  );
}

interface Props {
  members: StageMember[];
  stageImage: string;
  planTitle: string;
  planDate: string;
  ipChannelToRf: Record<string, string>;
  initialStagePositions: StagePositions;
  fullscreen?: boolean;
  initialReversed?: boolean;
  photoMap?: Record<string, string>;
  backgroundIsStream?: boolean;
  backgroundRotateDeg?: number;
  planItems?: PcoPlanItem[];
  stageObjectChoices?: StageObjectChoice[];
  /** Initial stage sizing config (server-rendered); updated live via socket. */
  stageConfig?: StageUiConfig;
  /** Initial people-photo config (server-rendered); updated live via socket. */
  peopleConfig?: PeopleUiConfig;
}

// ─── Pure helpers ──────────────────────────────────────────────────────────────

function getPosKey(m: StageMember): string { return m.position; }

/** True when two rosters are identical in the fields the canvas renders. */
function sameRoster(a: StageMember[], b: StageMember[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((m, i) => {
    const n = b[i]!;
    return m.id === n.id && m.name === n.name && m.position === n.position
        && m.team === n.team && m.micAssignment === n.micAssignment;
  });
}

function getTeamRgb(position: string, team: 'Vocalists' | 'Band'): string {
  if (team === 'Band') {
    const p = position.trim().toLowerCase();
    if (p.includes('eg') || p.includes('electric') || p.includes('acoustic'))
      return '252, 140, 140';
    if (p.includes('bass') || p.includes('drum'))
      return '190, 110, 255';
    if (p.includes('piano') || p.includes('keys'))
      return '100, 240, 130';
  }
  return '255, 210, 60';
}


function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Collapse people scheduled on more than one team into a single card.
 *
 * PCO lists a vocalist who also plays acoustic as two separate members, which
 * would otherwise render (and have to be dragged) as two pucks. The mic-holding
 * entry becomes the primary so the card keeps its RF telemetry, its saved
 * `position` puck key, and its place in the vocal templates; the other roles
 * ride along in `extraRoles` for display.
 */
function mergeDuplicateRoles(list: StageMember[]): StageMember[] {
  const groups = new Map<string, StageMember[]>();
  for (const m of list) {
    const key   = normalizeName(m.name);
    const group = groups.get(key);
    if (group) group.push(m);
    else groups.set(key, [m]);
  }

  const out     = [];
  const emitted = new Set<string>();
  for (const m of list) {
    const key = normalizeName(m.name);
    if (emitted.has(key)) continue;
    emitted.add(key);

    const group = groups.get(key)!;
    if (group.length === 1) { out.push(m); continue; }

    const primary = group.find(g => g.micAssignment) ?? group[0]!;
    out.push({
      ...primary,
      extraRoles: group
        .filter(g => g !== primary)
        .map(g => ({ position: g.position, team: g.team })),
    });
  }
  return out;
}

function formatDate(iso: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric',
    });
  } catch { return iso; }
}

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([a-f\d]{6}|[a-f\d]{3})$/i.exec(hex.trim());
  if (!m) return hex; // fall back to the raw value
  const raw = m[1]!;
  const full = raw.length === 3 ? raw.split('').map(c => c + c).join('') : raw;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

function snapToGrid(v: number): number {
  return Math.round(v / GRID) * GRID;
}

function lookupPhoto(photoMap: Record<string, string>, ...candidates: (string | null | undefined)[]): string | null {
  function tryKey(k: string): string | null {
    return photoMap[k] ?? photoMap[k.toLowerCase()] ?? photoMap[k.toLowerCase().replace(/_/g, ' ')] ?? null;
  }
  for (const c of candidates) {
    if (!c) continue;
    const direct = tryKey(c);
    if (direct) return direct;
    // For full names like "Bill Crawford", also try "Bill_C" then "Bill"
    if (c.includes(' ')) {
      const parts = c.trim().split(/\s+/);
      const derived = `${parts[0]}_${parts.at(-1)![0]!.toUpperCase()}`;
      const r = tryKey(derived) ?? tryKey(parts[0]!);
      if (r) return r;
    }
  }
  return null;
}

function batteryColor(pct: number | null): string {
  if (pct === null) return 'rgba(255,255,255,0.12)';
  if (pct >= 60) return '#10B981';
  if (pct >= 40) return '#F59E0B';
  if (pct >= 20) return '#F97316';
  return '#EF4444';
}

function formatPositionLabel(position: string, team: 'Vocalists' | 'Band'): string {
  if (team === 'Vocalists') {
    const m = position.match(/^(RF\d+)/i);
    if (m) return m[1];
  }
  return position.slice(0, 16);
}

function mergeWithStaging(members: StageMember[], existing: Positions): Positions {
  const result = { ...existing };
  let idx = 0;
  for (const m of members) {
    const key = getPosKey(m);
    if (!result[key]) {
      const col = idx % STAGING_COLS;
      const row = Math.floor(idx / STAGING_COLS);
      result[key] = {
        x: STAGING_X + col * STAGING_GAP,
        y: STAGING_Y + row * STAGING_VGAP,
      };
      idx++;
    }
  }
  return result;
}

function resolveScenePositions(data: StagePositions, sceneId: string): Positions {
  const def    = data.scenes['default']?.puckPositions ?? {};
  const active = data.scenes[sceneId]?.puckPositions   ?? {};
  return { ...def, ...active };
}

// ─── Component ────────────────────────────────────────────────────────────────

export function StagePlotCanvas({
  members: initialMembers,
  stageImage,
  planTitle,
  planDate,
  ipChannelToRf,
  initialStagePositions,
  fullscreen = false,
  initialReversed = true,
  photoMap = {},
  backgroundIsStream = false,
  backgroundRotateDeg = 0,
  planItems = [],
  stageObjectChoices = [],
  stageConfig = DEFAULT_UI_CONFIG.stage,
  peopleConfig = DEFAULT_UI_CONFIG.people,
}: Props) {
  const outerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  // Live-editable UI config. Seeded from server props; the socket `config:update`
  // listener below is the live-update path (the page is force-dynamic, so a fresh
  // navigation always remounts with current values).
  const [stageCfg,  setStageCfg]  = useState<StageUiConfig>(stageConfig);
  const [peopleCfg, setPeopleCfg] = useState<PeopleUiConfig>(peopleConfig);
  // Resolved size multiplier for a puck: per-card override → global default.
  const cardScaleFor = useCallback(
    (rfKey: string | null): number =>
      (rfKey ? stageCfg.cardOverrides[rfKey]?.scale : undefined) ?? stageCfg.cardScale,
    [stageCfg],
  );

  // Members start from the server prop, then refresh from data-pool.json on a
  // 30s poll (no external API) so name/position/mic changes appear hands-free.
  const [members, setMembers] = useState(initialMembers);
  // Everything downstream — pucks, puck keys, staging, templates — works off the
  // merged list so a double-booked person is one card, not two.
  const mergedMembers = useMemo(() => mergeDuplicateRoles(members), [members]);
  const [scale,           setScale]           = useState(1);
  const [reversed,        setReversed]        = useState(initialReversed);
  const [positions,       setPositions]       = useState<Positions>({});
  const [selected,        setSelected]        = useState<string | null>(null);
  const [hoveredKey,      setHoveredKey]      = useState<string | null>(null);
  const [activeSceneId,   setActiveSceneId]   = useState(initialStagePositions.activeSceneId);
  const [sceneTransition, setSceneTransition] = useState(false);
  const [vocalTemplates,  setVocalTemplates]  = useState<Record<string, Pos[]>>(
    initialStagePositions.vocalTemplates ?? {}
  );
  const [savedFlash,      setSavedFlash]      = useState<string | null>(null);
  const [assets,          setAssets]          = useState<StageAsset[]>(initialStagePositions.stageAssets ?? []);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [pickerOpen,      setPickerOpen]      = useState(true);

  // Rehydrate picker open/closed preference from localStorage after mount so we
  // don't ping-pong SSR vs client state.
  useEffect(() => {
    try {
      const stored = localStorage.getItem('stage-plot-picker-open');
      if (stored === '0') setPickerOpen(false);
    } catch { /* ignore */ }
  }, []);
  const togglePicker = useCallback(() => {
    setPickerOpen(v => {
      const next = !v;
      try { localStorage.setItem('stage-plot-picker-open', next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  }, []);
  const assetsRef = useRef<StageAsset[]>(assets);
  useEffect(() => { assetsRef.current = assets; }, [assets]);

  const [textLabels,     setTextLabels]     = useState<StageTextLabel[]>(initialStagePositions.stageTextLabels ?? []);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
  const textLabelsRef = useRef<StageTextLabel[]>(textLabels);
  useEffect(() => { textLabelsRef.current = textLabels; }, [textLabels]);
  // Per-scene positions cache, seeded from initial props and refreshed by
  // scene-change broadcasts. Used for optimistic local updates on click.
  const [sceneCache,      setSceneCache]      = useState<Record<string, Record<string, Pos>>>(() => {
    const out: Record<string, Record<string, Pos>> = {};
    for (const [id, scene] of Object.entries(initialStagePositions.scenes)) {
      out[id] = scene.puckPositions ?? {};
    }
    return out;
  });

  const activeSceneIdRef = useRef(activeSceneId);
  const membersRef       = useRef(mergedMembers);
  const positionsRef     = useRef<Positions>({});
  useEffect(() => { activeSceneIdRef.current = activeSceneId; }, [activeSceneId]);
  useEffect(() => { membersRef.current = mergedMembers; }, [mergedMembers]);
  useEffect(() => { positionsRef.current = positions; }, [positions]);

  // Live SSC state keyed by RF number
  const [muteByRf,     setMuteByRf]     = useState<Record<string, boolean | null>>({});
  const [batteryByRf,  setBatteryByRf]  = useState<Record<string, number | null>>({});
  const [signalByRf,   setSignalByRf]   = useState<Record<string, number | null>>({});
  const [hwByRf,       setHwByRf]       = useState<Record<string, string | null>>({});
  const [afByRf,       setAfByRf]       = useState<Record<string, number>>({});
  const [lifetimeByRf, setLifetimeByRf] = useState<Record<string, number | null>>({});
  const [txConnByRf,   setTxConnByRf]   = useState<Record<string, boolean>>({});
  const [freqByRf,     setFreqByRf]     = useState<Record<string, number | null>>({});

  const ipChannelToRfRef = useRef(ipChannelToRf);
  useEffect(() => { ipChannelToRfRef.current = ipChannelToRf; }, [ipChannelToRf]);

  const socketRef      = useRef<{ emit: (ev: string, d: unknown) => void } | null>(null);
  const lastEmitMsRef  = useRef<number>(0);

  // ── Periodic member refresh (every 30s, no external API) ──────────────────────
  // Re-reads the whole roster out of data-pool.json via a server action, so
  // people added to or removed from the plan appear/disappear on the kiosk
  // screens hands-free. (The previous version only patched names onto members it
  // already had, which is why a re-scheduled plan never reached the displays
  // without someone reloading the browser.) Positions are keyed separately by
  // position name, so an unchanged person keeps their spot on stage.
  const refreshMembers = useCallback(async () => {
    try {
      const next = await loadStageMembersAction();
      if (next.length === 0) return;
      setMembers(prev => (sameRoster(prev, next) ? prev : next));
    } catch { /* ignore — retry next tick */ }
  }, []);

  useEffect(() => {
    const id = setInterval(() => { void refreshMembers(); }, 30_000);
    return () => clearInterval(id);
  }, [refreshMembers]);

  // ── Reconnect resync ─────────────────────────────────────────────────────────
  // Pulls the authoritative stage state back from disk. Invoked by the socket's
  // `connect` handler on every reconnect (never on first load — the server
  // already rendered that state into the page).
  const resync = useCallback(async () => {
    try {
      const data = await getStagePositions();
      setAssets(data.stageAssets ?? []);
      setTextLabels(data.stageTextLabels ?? []);
      setSceneCache(() => {
        const out: Record<string, Record<string, Pos>> = {};
        for (const [id, scene] of Object.entries(data.scenes)) out[id] = scene.puckPositions ?? {};
        return out;
      });
      // Don't yank a puck out from under someone mid-drag.
      if (!drag.current) {
        const resolved = resolveScenePositions(data, activeSceneIdRef.current);
        setPositions(prev => mergeWithStaging(membersRef.current, { ...prev, ...resolved }));
      }
    } catch { /* server not back yet — the next reconnect will retry */ }
    void refreshMembers();
  }, [refreshMembers]);

  // ── Socket.io ─────────────────────────────────────────────────────────────────
  // Runs once: `resync` and `refreshMembers` are stable callbacks, so listing
  // them as deps doesn't cause the socket to be torn down and rebuilt.
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    // The first `connect` is the initial handshake — the page was server-rendered
    // with current state, so there's nothing to pull down. Every later one is a
    // reconnect and does need a resync.
    let firstConnect = true;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socketRef.current = socket;

      // Re-sync after every reconnect.
      //
      // Scene changes, asset edits and text edits are fire-and-forget broadcasts
      // — there's no replay. A kiosk that lost its socket for even a moment (app
      // restart, Wi-Fi blip, display asleep) therefore missed them permanently
      // and sat there showing a stale stage until someone reloaded it. Socket.io
      // reconnects on its own; this pulls the authoritative state back down when
      // it does, so the screens self-heal.
      socket.on('connect', () => {
        if (firstConnect) { firstConnect = false; return; }
        void resync();
      });

      // Fresh PCO sync landed on the server — pull the new roster immediately
      // rather than waiting out the rest of the 30s poll.
      socket.on('pco:sync', () => { void refreshMembers(); });

      // Live config edits from the /config page — update the stage instantly.
      socket.on('config:update', (cfg: UiConfig) => {
        if (cfg?.stage)  setStageCfg(cfg.stage);
        if (cfg?.people) setPeopleCfg(cfg.people);
      });

      socket.on('ssc:update', (u: SscUpdate) => {
        const rfKey = ipChannelToRfRef.current[`${u.receiverIp}:${u.channel}`];
        if (!rfKey) return;
        setMuteByRf(prev    => ({ ...prev, [rfKey]: u.mute    }));
        setBatteryByRf(prev => ({ ...prev, [rfKey]: u.battery }));
        setSignalByRf(prev  => ({ ...prev, [rfKey]: u.signal  }));
        setHwByRf(prev      => ({ ...prev, [rfKey]: u.txName  }));
        setTxConnByRf(prev  => ({ ...prev, [rfKey]: u.txConnected }));
        if (u.af != null)              setAfByRf(prev       => ({ ...prev, [rfKey]: u.af! }));
        if (u.batteryLifetime != null) setLifetimeByRf(prev => ({ ...prev, [rfKey]: u.batteryLifetime! }));
        if (u.frequency != null)       setFreqByRf(prev     => ({ ...prev, [rfKey]: u.frequency! }));
      });

      socket.on('stage:scene-change', (payload: SceneChangePayload) => {
        // If we just initiated this same scene change locally, skip applying
        // positions from the broadcast AND don't refresh cache — the broadcast
        // snapshot may be stale relative to drag saves we've already made.
        // We still sync activeSceneId so the UI's active highlight matches.
        const recent = recentClickRef.current;
        const isOwnEcho = recent && recent.sceneId === payload.sceneId && Date.now() - recent.ts < 1500;
        if (isOwnEcho) {
          setActiveSceneId(payload.sceneId);
          activeSceneIdRef.current = payload.sceneId;
          return;
        }

        // External scene change — refresh cache and apply positions.
        setSceneCache(prev => ({
          ...prev,
          default:           payload.defaultPositions,
          [payload.sceneId]: payload.scenePositions,
        }));

        const merged = { ...payload.defaultPositions, ...payload.scenePositions };
        setActiveSceneId(payload.sceneId);
        activeSceneIdRef.current = payload.sceneId;
        setSceneTransition(true);
        setPositions(prev => mergeWithStaging(membersRef.current, { ...prev, ...merged }));
        setTimeout(() => setSceneTransition(false), 500);
      });

      // Live drag updates from other clients (server uses broadcast so we never get our own)
      socket.on('stage:puck-move', (data: { posKey: string; x: number; y: number }) => {
        setPositions(prev => ({ ...prev, [data.posKey]: { x: data.x, y: data.y } }));
      });

      // Bulk position updates from template applies on another client — animate.
      socket.on('stage:bulk-move', (data: { positions: Record<string, Pos> }) => {
        setSceneTransition(true);
        setPositions(prev => ({ ...prev, ...data.positions }));
        setTimeout(() => setSceneTransition(false), 500);
      });

      // Authoritative asset list from updateAssets() server action.
      socket.on('stage:assets-update', (data: { assets: StageAsset[] }) => {
        setAssets(data.assets);
      });

      // Live move/resize from another client mid-drag (we don't get our own).
      socket.on('stage:asset-move', (data: { id: string; x: number; y: number; width: number; height: number }) => {
        setAssets(prev => prev.map(a => a.id === data.id ? { ...a, x: data.x, y: data.y, width: data.width, height: data.height } : a));
      });

      socket.on('stage:text-update', (data: { labels: StageTextLabel[] }) => {
        setTextLabels(data.labels);
      });
      socket.on('stage:text-move', (data: { id: string; x: number; y: number; width: number; height: number }) => {
        setTextLabels(prev => prev.map(t => t.id === data.id ? { ...t, x: data.x, y: data.y, width: data.width, height: data.height } : t));
      });

      cleanup = () => { socketRef.current = null; socket.disconnect(); };
    })();
    return () => cleanup?.();
  }, [resync, refreshMembers]);

  // ── Scale ────────────────────────────────────────────────────────────────────
  useLayoutEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    const computeScale = (w: number, _h: number) => {
      // Fullscreen kiosks (stage-plot-front/back) run on dedicated 1920×1080
      // displays — render at native 1:1 so layout coordinates map exactly to
      // physical pixels regardless of browser chrome.
      if (fullscreen) return 1;
      return Math.min(1, w / STAGE_W);
    };
    setScale(computeScale(el.clientWidth, el.clientHeight));
    const obs = new ResizeObserver(([entry]) => {
      const { width: w = 0, height: h = 0 } = entry?.contentRect ?? {};
      if (w > 0) setScale(computeScale(w, h));
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [fullscreen]);

  useEffect(() => {
    if (!fullscreen) return;
    const prev = {
      body: document.body.style.backgroundColor,
      html: document.documentElement.style.backgroundColor,
    };
    document.body.style.backgroundColor = 'transparent';
    document.documentElement.style.backgroundColor = 'transparent';
    return () => {
      document.body.style.backgroundColor = prev.body;
      document.documentElement.style.backgroundColor = prev.html;
    };
  }, [fullscreen]);

  // ── Initial positions ─────────────────────────────────────────────────────────
  useEffect(() => {
    const serverPos    = resolveScenePositions(initialStagePositions, initialStagePositions.activeSceneId);
    const hasServerData = Object.keys(serverPos).length > 0;

    if (hasServerData) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPositions(mergeWithStaging(mergedMembers, serverPos));
      return;
    }

    let legacy: Positions = {};
    try {
      const raw = localStorage.getItem(LEGACY_POSITIONS_KEY);
      if (raw) legacy = JSON.parse(raw) as Positions;
    } catch { /* ignore */ }

    if (Object.keys(legacy).length > 0) {
      migrateDefaultScene(legacy).catch(() => {});
      localStorage.removeItem(LEGACY_POSITIONS_KEY);
    }

    setPositions(mergeWithStaging(mergedMembers, legacy));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── New-member detection ──────────────────────────────────────────────────────
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPositions(prev => mergeWithStaging(mergedMembers, prev));
  }, [mergedMembers]);

  // ── Drag ─────────────────────────────────────────────────────────────────────
  const drag = useRef<{
    posKey: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-poskey]');
      if (!el) return;
      const posKey = el.dataset['poskey'];
      if (!posKey) return;

      const base = positions[posKey] ?? { x: STAGING_X, y: STAGING_Y };
      e.currentTarget.setPointerCapture(e.pointerId);

      drag.current = {
        posKey,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origX: base.x,
        origY: base.y,
      };

      if (stageRef.current) stageRef.current.style.cursor = 'grabbing';
      setSceneTransition(false);
      setSelected(posKey);
    },
    [positions],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!drag.current) return;
      const { posKey, startClientX, startClientY, origX, origY } = drag.current;
      const dxStage = (e.clientX - startClientX) / scale;
      const dyStage = (e.clientY - startClientY) / scale;
      const newX = reversed ? origX - dxStage : origX + dxStage;
      const newY = reversed ? origY - dyStage : origY + dyStage;
      const snappedX = snapToGrid(Math.max(0, Math.min(STAGE_W - BOX,    newX)));
      const snappedY = snapToGrid(Math.max(0, Math.min(STAGE_H - PUCK_H, newY)));
      setPositions(prev => ({ ...prev, [posKey]: { x: snappedX, y: snappedY } }));
      // Broadcast to other clients at ~20 fps
      const now = performance.now();
      if (now - lastEmitMsRef.current > 50) {
        lastEmitMsRef.current = now;
        socketRef.current?.emit('stage:puck-move', { posKey, x: snappedX, y: snappedY });
      }
    },
    [scale, reversed],
  );

  const handlePointerUp = useCallback(() => {
    if (!drag.current) return;
    drag.current = null;
    if (stageRef.current) stageRef.current.style.cursor = '';
    const sceneId   = activeSceneIdRef.current;
    const positions = { ...positionsRef.current };
    // Update local cache so subsequent clicks of this scene apply fresh
    // positions instead of the stale broadcast snapshot from selectPcoItem.
    setSceneCache(prev => ({ ...prev, [sceneId]: positions }));
    console.log('[drag] pointerUp → saveScene', sceneId);
    saveScene(sceneId, positions)
      .then(() => console.log('[drag] saveScene resolved'))
      .catch(err => console.error('[drag] saveScene failed:', err));
  }, []);

  // ── Templates ────────────────────────────────────────────────────────────────
  const applyTemplate = useCallback((templateId: string) => {
    const slots = vocalTemplates[templateId] ?? getDefaultSlots(templateId);
    if (slots.length === 0) return;

    const vocalists = membersRef.current
      .filter(m => m.team === 'Vocalists')
      .sort((a, b) => rfNumber(a) - rfNumber(b));

    const newPositions: Record<string, Pos> = {};
    vocalists.forEach((v, i) => {
      const slot = slots[i] ?? slots[slots.length - 1];
      if (slot) newPositions[v.position] = slot;
    });

    const merged = { ...positionsRef.current, ...newPositions };
    setSceneTransition(true);
    setPositions(merged);
    socketRef.current?.emit('stage:bulk-move', { positions: newPositions });
    saveScene(activeSceneIdRef.current, merged).catch(() => {});
    setTimeout(() => setSceneTransition(false), 500);
  }, [vocalTemplates]);

  const handleSaveTemplate = useCallback((templateId: string) => {
    const vocalists = membersRef.current
      .filter(m => m.team === 'Vocalists')
      .sort((a, b) => rfNumber(a) - rfNumber(b));

    const slots: Pos[] = vocalists.map(v =>
      positionsRef.current[v.position] ?? { x: STAGING_X, y: STAGING_Y }
    );

    setVocalTemplates(prev => ({ ...prev, [templateId]: slots }));
    saveVocalTemplate(templateId, slots).catch(() => {});

    setSavedFlash(templateId);
    setTimeout(() => setSavedFlash(prev => (prev === templateId ? null : prev)), 1200);
  }, []);

  // ── PCO item picker ──────────────────────────────────────────────────────────
  // When the user clicks a scene we eagerly update activeSceneIdRef so that an
  // immediate drag-and-release saves to the right scene without waiting for the
  // websocket broadcast to round-trip back. recentClickRef lets us suppress our
  // own broadcast echo so it doesn't overwrite drags made while the broadcast
  // was in flight.
  const recentClickRef = useRef<{ sceneId: string; ts: number } | null>(null);

  const applySceneFromCache = useCallback((sceneId: string) => {
    const scenePositions   = sceneCache[sceneId]   ?? {};
    const defaultPositions = sceneCache['default'] ?? {};
    const merged = { ...defaultPositions, ...scenePositions };
    if (Object.keys(merged).length === 0) return;
    setSceneTransition(true);
    setPositions(prev => mergeWithStaging(membersRef.current, { ...prev, ...merged }));
    setTimeout(() => setSceneTransition(false), 500);
  }, [sceneCache]);

  const handleSelectItem = useCallback((item: PcoPlanItem) => {
    const sceneId = `pco:${item.id}`;
    recentClickRef.current     = { sceneId, ts: Date.now() };
    activeSceneIdRef.current   = sceneId;
    setActiveSceneId(sceneId);
    applySceneFromCache(sceneId);
    selectPcoItem({
      id:       item.id,
      title:    item.title,
      itemType: item.itemType,
      header:   item.header,
    }).catch(() => {});
  }, [applySceneFromCache]);

  const handleSelectDefault = useCallback(() => {
    recentClickRef.current   = { sceneId: 'default', ts: Date.now() };
    activeSceneIdRef.current = 'default';
    setActiveSceneId('default');
    applySceneFromCache('default');
    setActiveScene('default').catch(() => {});
  }, [applySceneFromCache]);

  // ── Stage object assets ──────────────────────────────────────────────────────
  const persistAssets = useCallback((next: StageAsset[]) => {
    setAssets(next);
    updateAssets(next).catch(() => {});
  }, []);

  const handleAddAsset = useCallback((choice: StageObjectChoice) => {
    const newAsset: StageAsset = {
      id:        Math.random().toString(36).slice(2, 10),
      imageFile: choice.filename,
      x:         (STAGE_W - 200) / 2,
      y:         (STAGE_H - 200) / 2,
      width:     200,
      height:    200,
    };
    persistAssets([...assetsRef.current, newAsset]);
    setSelectedAssetId(newAsset.id);
  }, [persistAssets]);

  const handleRemoveAsset = useCallback((id: string) => {
    persistAssets(assetsRef.current.filter(a => a.id !== id));
    setSelectedAssetId(prev => prev === id ? null : prev);
  }, [persistAssets]);

  // Live-only update during drag/resize — broadcasts to other clients without
  // touching disk. The authoritative save fires on pointerUp via persistAssets.
  const updateAssetLive = useCallback((id: string, patch: Partial<Pick<StageAsset, 'x' | 'y' | 'width' | 'height'>>) => {
    setAssets(prev => prev.map(a => a.id === id ? { ...a, ...patch } : a));
    const a = assetsRef.current.find(x => x.id === id);
    if (a) {
      socketRef.current?.emit('stage:asset-move', { id, x: patch.x ?? a.x, y: patch.y ?? a.y, width: patch.width ?? a.width, height: patch.height ?? a.height });
    }
  }, []);

  // ── Text labels ──────────────────────────────────────────────────────────────
  const persistTextLabels = useCallback((next: StageTextLabel[]) => {
    setTextLabels(next);
    updateTextLabels(next).catch(() => {});
  }, []);

  const handleAddText = useCallback(() => {
    const newLabel: StageTextLabel = {
      id:        Math.random().toString(36).slice(2, 10),
      text:      'Text',
      x:         (STAGE_W - 300) / 2,
      y:         (STAGE_H - 80) / 2,
      width:     300,
      height:    80,
      fontSize:  32,
      fontColor: '#ffffff',
      bgEnabled: false,
      bgColor:   '#000000',
      bgOpacity: 0.5,
    };
    persistTextLabels([...textLabelsRef.current, newLabel]);
    setSelectedTextId(newLabel.id);
  }, [persistTextLabels]);

  const handleRemoveText = useCallback((id: string) => {
    persistTextLabels(textLabelsRef.current.filter(t => t.id !== id));
    setSelectedTextId(prev => prev === id ? null : prev);
  }, [persistTextLabels]);

  const updateTextLive = useCallback((id: string, patch: Partial<Pick<StageTextLabel, 'x' | 'y' | 'width' | 'height'>>) => {
    setTextLabels(prev => prev.map(t => t.id === id ? { ...t, ...patch } : t));
    const t = textLabelsRef.current.find(x => x.id === id);
    if (t) {
      socketRef.current?.emit('stage:text-move', { id, x: patch.x ?? t.x, y: patch.y ?? t.y, width: patch.width ?? t.width, height: patch.height ?? t.height });
    }
  }, []);

  const updateTextProps = useCallback((id: string, patch: Partial<StageTextLabel>) => {
    const next = textLabelsRef.current.map(t => t.id === id ? { ...t, ...patch } : t);
    persistTextLabels(next);
  }, [persistTextLabels]);

  // Group items by header for the picker panel.
  const groupedItems = (() => {
    const groups: { header: string; items: PcoPlanItem[] }[] = [];
    let current: { header: string; items: PcoPlanItem[] } | null = null;
    for (const it of planItems) {
      if (it.itemType === 'header') continue; // headers become section labels
      const key = it.header ?? 'Other';
      if (!current || current.header !== key) {
        current = { header: key, items: [] };
        groups.push(current);
      }
      current.items.push(it);
    }
    return groups;
  })();

  // ── Render ───────────────────────────────────────────────────────────────────
  return (
    <div
      className={fullscreen ? undefined : 'w-full select-none'}
      style={fullscreen ? {
        position:   'fixed',
        inset:       0,
        zIndex:      50,
        background: 'transparent',
        display:    'flex',
        alignItems: 'center',
        justifyContent: 'center',
        userSelect: 'none',
        overflow:   'hidden',
      } : undefined}
    >
      <style>{`
        @keyframes breathe {
          0%, 100% { box-shadow: 0 0 8px 2px rgba(16,185,129,0.12); }
          50%       { box-shadow: 0 0 28px 8px rgba(16,185,129,0.32); }
        }
        @keyframes mutePulse {
          0%, 100% { box-shadow: 0 0 10px 3px rgba(239,68,68,0.4), 0 0 30px rgba(239,68,68,0.15); }
          50%       { box-shadow: 0 0 22px 6px rgba(239,68,68,0.7), 0 0 50px rgba(239,68,68,0.3); }
        }
        @keyframes lowBattPulse {
          0%, 100% { box-shadow: 0 0 8px 2px rgba(239,68,68,0.3); }
          50%       { box-shadow: 0 0 20px 5px rgba(239,68,68,0.65); }
        }
      `}</style>

      {/* Header — hidden in fullscreen */}
      {!fullscreen && (
        <div className="flex flex-wrap items-start justify-between gap-3 mb-3 px-1">
          <div>
            {planTitle && <h2 className="text-white font-semibold text-lg leading-tight">{planTitle}</h2>}
            {planDate  && <p className="text-zinc-400 text-sm mt-0.5">{formatDate(planDate)}</p>}
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {selected && positions[selected] && (
              <span
                className="text-xs px-2.5 py-1 rounded-md bg-zinc-900 border border-zinc-700 text-zinc-300 font-mono whitespace-nowrap select-text"
                title="Click to copy"
                onClick={() => {
                  const p = positions[selected];
                  if (p) navigator.clipboard?.writeText(`{ x: ${p.x}, y: ${p.y} }`);
                }}
              >
                <span className="text-zinc-500">{selected}</span>
                {'  '}<span className="text-cyan-400">x:</span>{positions[selected].x}
                {'  '}<span className="text-cyan-400">y:</span>{positions[selected].y}
              </span>
            )}
            {activeSceneId !== 'default' && (
              <span className="text-xs px-2.5 py-1 rounded-full bg-indigo-900 text-indigo-300 border border-indigo-700 font-medium">
                Scene: {activeSceneId}
              </span>
            )}
            <button
              onClick={() => setSelected(null)}
              className={`text-xs px-2.5 py-1.5 rounded-lg transition-colors ${selected ? 'bg-zinc-700 text-zinc-200 hover:bg-zinc-600' : 'bg-zinc-800 text-zinc-500 cursor-not-allowed'}`}
              disabled={!selected}
            >
              Clear
            </button>
            <button
              onClick={() => setReversed(v => !v)}
              className="text-sm font-medium bg-zinc-800 text-white px-3 py-1.5 rounded-lg hover:bg-zinc-700 active:bg-zinc-600 transition-colors"
            >
              {reversed ? '🎤 Stage' : '🎭 Audience'}
            </button>
          </div>
        </div>
      )}

      {/* Vocalist layout templates — hidden in fullscreen */}
      {!fullscreen && (
        <>
          <div className="flex flex-wrap items-center gap-2 mb-2 px-1">
            <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-widest mr-1 select-none w-20 shrink-0">
              VOCAL LAYOUT
            </span>
            {VOCAL_TEMPLATES.map(t => (
              <button
                key={t.id}
                onClick={() => applyTemplate(t.id)}
                className="text-xs px-3 py-1 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-300 hover:bg-zinc-700 active:bg-zinc-600 transition-colors"
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2 mb-3 px-1">
            <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-widest mr-1 select-none w-20 shrink-0">
              SAVE AS
            </span>
            {VOCAL_TEMPLATES.map(t => {
              const flashing = savedFlash === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => handleSaveTemplate(t.id)}
                  className={`text-xs px-3 py-1 rounded-full border transition-colors ${
                    flashing
                      ? 'bg-emerald-700 border-emerald-500 text-white'
                      : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 active:bg-zinc-700'
                  }`}
                >
                  {flashing ? 'Saved!' : t.saveLabel}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2 mb-3 px-1">
            <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-widest mr-1 select-none w-20 shrink-0">
              OBJECTS
            </span>
            <button
              onClick={handleAddText}
              className="text-xs px-3 py-1 rounded-full bg-zinc-900 border border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white active:bg-zinc-700 transition-colors inline-flex items-center gap-1.5"
              title="Add a text label"
            >
              <span className="text-cyan-400">+</span>Text
            </button>
            {stageObjectChoices.map(c => (
              <button
                key={c.filename}
                onClick={() => handleAddAsset(c)}
                className="text-xs px-3 py-1 rounded-full bg-zinc-900 border border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white active:bg-zinc-700 transition-colors inline-flex items-center gap-1.5"
                title={`Add ${c.label}`}
              >
                <span className="text-cyan-400">+</span>{c.label}
              </button>
            ))}
          </div>
        </>
      )}

      {/* Scaled stage canvas */}
      <div
        ref={outerRef}
        className={fullscreen ? undefined : 'w-full rounded-xl overflow-hidden border border-zinc-800'}
        style={fullscreen ? {
          position: 'absolute',
          inset:     0,
          overflow: 'hidden',
        } : { height: Math.round(STAGE_H * scale) }}
      >
        <div
          ref={stageRef}
          style={{
            position:           'relative',
            width:               STAGE_W,
            height:              STAGE_H,
            transform:          `scale(${scale})`,
            transformOrigin:    fullscreen ? 'center center' : 'top left',
            ...(fullscreen && {
              left: '50%',
              top:  '50%',
              marginLeft: -(STAGE_W / 2),
              marginTop:  -(STAGE_H / 2),
            }),
            backgroundImage:    fullscreen || backgroundIsStream ? undefined : `url('${stageImage}')`,
            backgroundSize:     'cover',
            backgroundPosition: 'center',
            backgroundColor:    fullscreen ? 'transparent' : '#08080f',
            touchAction:        'none',
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
        >
          {/* MJPEG / streaming background — self-healing, see StreamBackground */}
          {backgroundIsStream && (
            <StreamBackground
              key={stageImage}
              src={stageImage}
              style={{
                position:      'absolute',
                inset:          0,
                width:         '100%',
                height:        '100%',
                objectFit:     'cover',
                objectPosition: 'center',
                transform:     `${backgroundRotateDeg ? `rotate(${backgroundRotateDeg}deg) ` : ''}scale(${stageCfg.bgScale})`,
                pointerEvents: 'none',
                userSelect:    'none',
                zIndex:         0,
              }}
            />
          )}

          {/* Gradient veil — hidden in fullscreen (transparent OBS mode) */}
          {!fullscreen && (
            <div style={{
              position: 'absolute', inset: 0,
              background: 'linear-gradient(180deg,rgba(0,0,0,0.6) 0%,rgba(0,0,0,0.1) 45%,rgba(0,0,0,0.5) 100%)',
              pointerEvents: 'none', zIndex: 0,
            }} />
          )}

          {/* No-image watermark */}
          {!fullscreen && !stageImage && (
            <span style={{
              position: 'absolute', bottom: 24, left: '50%',
              transform: 'translateX(-50%)',
              color: 'rgba(255,255,255,0.08)', fontSize: 64, fontWeight: 700,
              letterSpacing: '0.2em', pointerEvents: 'none', userSelect: 'none', zIndex: 0,
            }}>
              STAGE
            </span>
          )}

          {/* Staging area label — hidden in fullscreen */}
          {!fullscreen && (
            <div style={{
              position: 'absolute', top: 4, left: '50%', transform: 'translateX(-50%)',
              background: 'rgba(0,0,0,0.5)', color: 'rgba(255,255,255,0.25)', fontSize: 11,
              padding: '3px 14px', borderRadius: 20, pointerEvents: 'none',
              letterSpacing: '0.1em', whiteSpace: 'nowrap', zIndex: 1,
            }}>
              STAGING AREA — drag cards to their positions
            </div>
          )}

          {/* ── Text labels — render below pucks, above assets ────────────────── */}
          {textLabels.map(label => {
            const isSelected = selectedTextId === label.id;
            const displayX   = reversed ? STAGE_W - label.x - label.width  : label.x;
            const displayY   = reversed ? STAGE_H - label.y - label.height : label.y;
            const bgRgba     = label.bgEnabled ? hexToRgba(label.bgColor, label.bgOpacity) : 'transparent';
            return (
              <div
                key={label.id}
                onPointerDown={e => {
                  if (fullscreen) return;
                  // Editing the text content shouldn't start a drag.
                  const target = e.target as HTMLElement;
                  if (target.getAttribute('contenteditable') === 'true') return;
                  const mode = target.dataset['textHandle']; // 'resize' or undefined
                  const startClientX = e.clientX;
                  const startClientY = e.clientY;
                  const start = { x: label.x, y: label.y, width: label.width, height: label.height };
                  e.stopPropagation();
                  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                  setSelectedTextId(label.id);

                  const onMove = (ev: PointerEvent) => {
                    const dx = (ev.clientX - startClientX) / scale * (reversed ? -1 : 1);
                    const dy = (ev.clientY - startClientY) / scale * (reversed ? -1 : 1);
                    if (mode === 'resize') {
                      const w = Math.max(60, Math.min(STAGE_W - start.x, snapToGrid(start.width  + dx)));
                      const h = Math.max(32, Math.min(STAGE_H - start.y, snapToGrid(start.height + dy)));
                      updateTextLive(label.id, { width: w, height: h });
                    } else {
                      const x = Math.max(0, Math.min(STAGE_W - start.width,  snapToGrid(start.x + dx)));
                      const y = Math.max(0, Math.min(STAGE_H - start.height, snapToGrid(start.y + dy)));
                      updateTextLive(label.id, { x, y });
                    }
                  };
                  const onUp = () => {
                    window.removeEventListener('pointermove', onMove);
                    window.removeEventListener('pointerup',   onUp);
                    updateTextLabels(textLabelsRef.current).catch(() => {});
                  };
                  window.addEventListener('pointermove', onMove);
                  window.addEventListener('pointerup',   onUp);
                }}
                style={{
                  position: 'absolute',
                  left:      0,
                  top:       0,
                  width:     label.width,
                  height:    label.height,
                  transform: `translate(${displayX}px, ${displayY}px)`,
                  // Counter-rotate label text when stage is reversed so it stays
                  // readable for the operator.
                  zIndex:    isSelected ? 6 : 4,
                  cursor:    fullscreen ? 'default' : 'grab',
                  touchAction: 'none',
                  pointerEvents: fullscreen ? 'none' : 'auto',
                  display: 'flex',
                  alignItems:     'center',
                  justifyContent: 'center',
                  background:    bgRgba,
                  borderRadius:  6,
                }}
              >
                <div
                  contentEditable={!fullscreen && isSelected}
                  suppressContentEditableWarning
                  onBlur={e => {
                    const newText = e.currentTarget.innerText;
                    if (newText !== label.text) updateTextProps(label.id, { text: newText });
                  }}
                  onPointerDown={e => { if (isSelected && !fullscreen) e.stopPropagation(); }}
                  style={{
                    fontSize:   label.fontSize,
                    color:      label.fontColor,
                    fontWeight: 700,
                    lineHeight: 1.1,
                    textAlign:  'center',
                    padding:    '4px 10px',
                    outline:    'none',
                    cursor:     isSelected && !fullscreen ? 'text' : 'inherit',
                    width:      '100%',
                    whiteSpace: 'pre-wrap',
                    wordBreak:  'break-word',
                  }}
                >
                  {label.text}
                </div>

                {!fullscreen && isSelected && (
                  <>
                    {/* × delete */}
                    <button
                      onPointerDown={e => e.stopPropagation()}
                      onClick={e => { e.stopPropagation(); handleRemoveText(label.id); }}
                      style={{
                        position: 'absolute', top: -10, right: -10,
                        width: 24, height: 24, borderRadius: 12,
                        background: 'rgba(239,68,68,0.95)', color: '#fff',
                        border: '2px solid #fff', fontSize: 14, fontWeight: 700,
                        lineHeight: '20px', cursor: 'pointer', padding: 0,
                        boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
                      }}
                      title="Remove"
                    >×</button>
                    {/* resize handle */}
                    <div
                      data-text-handle="resize"
                      style={{
                        position: 'absolute', right: -8, bottom: -8,
                        width: 16, height: 16, borderRadius: 4,
                        background: '#fff', border: '2px solid #06b6d4',
                        cursor: 'nwse-resize',
                      }}
                      title="Resize"
                    />
                    {/* dashed selection outline */}
                    <div style={{
                      position: 'absolute', inset: -2,
                      border: '2px dashed rgba(6,182,212,0.7)',
                      pointerEvents: 'none', borderRadius: 6,
                    }} />
                  </>
                )}
              </div>
            );
          })}

          {/* ── Stage objects (assets) — render below pucks ───────────────────── */}
          {assets.map(asset => {
            const isSelected = selectedAssetId === asset.id;
            const displayX   = reversed ? STAGE_W - asset.x - asset.width  : asset.x;
            const displayY   = reversed ? STAGE_H - asset.y - asset.height : asset.y;
            return (
              <div
                key={asset.id}
                data-asset-id={asset.id}
                onPointerDown={e => {
                  if (fullscreen) return;
                  // Distinguish move vs resize via data-attribute on the target
                  const target = e.target as HTMLElement;
                  const mode   = target.dataset['assetHandle']; // 'resize' or undefined
                  const startClientX = e.clientX;
                  const startClientY = e.clientY;
                  const startA = { x: asset.x, y: asset.y, width: asset.width, height: asset.height };
                  e.stopPropagation();
                  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                  setSelectedAssetId(asset.id);

                  const onMove = (ev: PointerEvent) => {
                    const dx = (ev.clientX - startClientX) / scale * (reversed ? -1 : 1);
                    const dy = (ev.clientY - startClientY) / scale * (reversed ? -1 : 1);
                    if (mode === 'resize') {
                      const ratio = startA.width / startA.height;
                      let w = Math.max(40, snapToGrid(startA.width + dx));
                      let h = Math.max(40, snapToGrid(w / ratio));
                      w = Math.min(w, STAGE_W - startA.x);
                      h = Math.min(h, STAGE_H - startA.y);
                      updateAssetLive(asset.id, { width: w, height: h });
                    } else {
                      const x = Math.max(0, Math.min(STAGE_W - startA.width,  snapToGrid(startA.x + dx)));
                      const y = Math.max(0, Math.min(STAGE_H - startA.height, snapToGrid(startA.y + dy)));
                      updateAssetLive(asset.id, { x, y });
                    }
                  };
                  const onUp = () => {
                    window.removeEventListener('pointermove', onMove);
                    window.removeEventListener('pointerup',   onUp);
                    // Authoritative save (broadcasts via updateAssets)
                    updateAssets(assetsRef.current).catch(() => {});
                  };
                  window.addEventListener('pointermove', onMove);
                  window.addEventListener('pointerup',   onUp);
                }}
                style={{
                  position: 'absolute',
                  left:      0,
                  top:       0,
                  width:     asset.width,
                  height:    asset.height,
                  transform: `translate(${displayX}px, ${displayY}px)`,
                  zIndex:    isSelected ? 5 : 3,
                  cursor:    fullscreen ? 'default' : 'grab',
                  touchAction: 'none',
                  pointerEvents: fullscreen ? 'none' : 'auto',
                }}
              >
                <img
                  src={`/stage-objects/${encodeURIComponent(asset.imageFile)}`}
                  alt=""
                  draggable={false}
                  style={{ width: '100%', height: '100%', display: 'block', pointerEvents: 'none', userSelect: 'none' }}
                />
                {!fullscreen && isSelected && (
                  <>
                    {/* × delete */}
                    <button
                      onPointerDown={e => e.stopPropagation()}
                      onClick={e => { e.stopPropagation(); handleRemoveAsset(asset.id); }}
                      style={{
                        position: 'absolute', top: -10, right: -10,
                        width: 24, height: 24, borderRadius: 12,
                        background: 'rgba(239,68,68,0.95)', color: '#fff',
                        border: '2px solid #fff', fontSize: 14, fontWeight: 700,
                        lineHeight: '20px', cursor: 'pointer', padding: 0,
                        boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
                      }}
                      title="Remove"
                    >×</button>
                    {/* resize handle */}
                    <div
                      data-asset-handle="resize"
                      style={{
                        position: 'absolute', right: -8, bottom: -8,
                        width: 16, height: 16, borderRadius: 4,
                        background: '#fff', border: '2px solid #06b6d4',
                        cursor: 'nwse-resize',
                      }}
                      title="Resize"
                    />
                    {/* dashed selection outline */}
                    <div style={{
                      position: 'absolute', inset: -2,
                      border: '2px dashed rgba(6,182,212,0.7)',
                      pointerEvents: 'none', borderRadius: 4,
                    }} />
                  </>
                )}
              </div>
            );
          })}

          {/* ── Pucks ─────────────────────────────────────────────────────────── */}
          {mergedMembers.map(member => {
            const posKey = getPosKey(member);
            const base   = positions[posKey] ?? { x: STAGING_X, y: STAGING_Y };
            const displayX = reversed ? STAGE_W - base.x - BOX    : base.x;
            const displayY = reversed ? STAGE_H - base.y - PUCK_H : base.y;

            const rfKey   = member.micAssignment;
            const isMuted = rfKey ? muteByRf[rfKey]      === true : false;
            const battery = rfKey ? (batteryByRf[rfKey]  ?? null) : null;
            const signal  = rfKey ? (signalByRf[rfKey]   ?? null) : null;
            const hwName  = rfKey ? (hwByRf[rfKey]       ?? null) : null;
            const af      = rfKey ? (afByRf[rfKey]       ?? 0)    : 0;
            const lifetime = rfKey ? (lifetimeByRf[rfKey] ?? null) : null;
            const txConn  = rfKey ? (txConnByRf[rfKey]   ?? true) : false;
            const frequency = rfKey ? (freqByRf[rfKey]   ?? null) : null;
            const freqMhz = frequency
              ? `${(frequency > 1_000_000 ? frequency / 1_000_000 : frequency > 1_000 ? frequency / 1_000 : frequency).toFixed(3)}`
              : null;
            // When muted, the receiver reports no usable signal — show it as zero.
            const dispSignal = isMuted ? null : signal;

            const isOffline  = !!rfKey && !txConn;
            const isLowBatt  = battery !== null && battery < 15;
            const isLive     = !!rfKey && txConn && !isMuted;
            const isActive   = isLive && signal !== null && signal > 10;
            const isSelected = selected   === posKey;
            const isHovered  = hoveredKey === posKey;

            const teamRgb  = getTeamRgb(member.position, member.team);
            // A double-booked person gets a split card: primary team color on the
            // left half, their other team's color on the right.
            const secondRole = member.extraRoles?.[0] ?? null;
            const secondRgb  = secondRole ? getTeamRgb(secondRole.position, secondRole.team) : null;
            const battClr  = batteryColor(battery);
            const photo     = lookupPhoto(photoMap, hwName, member.name);
            const firstName = member.name.split(/\s+/)[0] ?? member.name;

            const auraExpand  = af * 0.3;
            const auraOpacity = isLive ? 0.08 + (af / 100) * 0.42 : 0;

            // Muted = "mic off": amber accent (not alarm-red), full info kept.
            const puckShadow = isMuted
              ? '0 0 0 1px rgba(245,158,11,0.35), 0 4px 20px rgba(0,0,0,0.7)'
              : isSelected
              ? '0 0 0 3px rgba(255,255,255,0.3), 0 6px 24px rgba(0,0,0,0.8)'
              : isLowBatt
              ? undefined
              : isActive
              ? `0 0 ${10 + af * 0.15}px ${2 + af * 0.05}px rgba(${teamRgb},0.22), 0 4px 20px rgba(0,0,0,0.7)`
              : '0 4px 20px rgba(0,0,0,0.7)';

            const puckAnimation = isMuted
              ? undefined
              : isLowBatt && !isSelected
              ? 'lowBattPulse 1.2s ease-in-out infinite'
              : isActive && !isSelected
              ? 'breathe 3.5s ease-in-out infinite'
              : undefined;

            // Mute / selection / offline are transient states worth more than the
            // decorative edge, so they keep the border; the split ring fills in
            // for the plain case (see splitRing below).
            const showSplitRing = !!secondRgb && !isMuted && !isSelected && !isOffline;

            const puckBorder = isMuted
              ? '2px solid rgba(245,158,11,0.85)'
              : isSelected
              ? '2px solid rgba(255,255,255,0.75)'
              : isOffline
              ? '1px solid rgba(255,255,255,0.06)'
              : showSplitRing
              ? 'none'
              : '1px solid rgba(255,255,255,0.11)';

            return (
              <div
                key={posKey}
                data-poskey={posKey}
                onMouseEnter={() => setHoveredKey(posKey)}
                onMouseLeave={() => setHoveredKey(null)}
                style={{
                  position:   'absolute',
                  left:        0,
                  top:         0,
                  width:       BOX,
                  height:      PUCK_H,
                  transform:  `translate(${displayX}px, ${displayY}px)`,
                  transition:  sceneTransition
                    ? 'transform 400ms cubic-bezier(0.34,1.56,0.64,1)'
                    : undefined,
                  willChange:  sceneTransition ? 'transform' : undefined,
                  cursor:     'grab',
                  userSelect: 'none',
                  zIndex:      isSelected ? 10 : isHovered ? 8 : 2,
                  overflow:   'visible',
                }}
              >
                {/* Aura glow — AF-reactive, soft ellipse behind card */}
                {auraOpacity > 0 && (
                  <div style={{
                    position:      'absolute',
                    left:          -(auraExpand / 2),
                    top:           -(auraExpand / 2),
                    width:          BOX    + auraExpand,
                    height:         PUCK_H + auraExpand,
                    borderRadius:   20,
                    background:    `radial-gradient(ellipse, rgba(${teamRgb},${auraOpacity.toFixed(2)}) 0%, transparent 70%)`,
                    pointerEvents: 'none',
                    transition:    'all 120ms ease-out',
                    zIndex:         0,
                  }} />
                )}

                {/* ── Card body ── */}
                <div style={{
                  position:             'relative',
                  width:                 BOX,
                  height:                PUCK_H,
                  // Visual size multiplier (per-card override → global). Applied
                  // here so the hit-area / drag math (outer div) stays BOX×PUCK_H.
                  transform:            `scale(${cardScaleFor(rfKey)})`,
                  transformOrigin:      'top left',
                  borderRadius:          12,
                  overflow:             'hidden',
                  background:            isMuted
                    ? (fullscreen ? 'rgb(28, 20, 4)'    : 'rgba(28, 20, 4, 0.90)')
                    : isOffline
                    ? (fullscreen ? 'rgb(22, 22, 30)'   : 'rgba(12, 12, 18, 0.78)')
                    : (fullscreen ? 'rgb(6, 10, 22)'    : 'rgba(6, 10, 22, 0.86)'),
                  backdropFilter:       fullscreen ? undefined : 'blur(12px)',
                  WebkitBackdropFilter: fullscreen ? undefined : 'blur(12px)',
                  border:                puckBorder,
                  boxShadow:             puckShadow,
                  animation:             puckAnimation,
                  display:              'flex',
                  flexDirection:        'column',
                  zIndex:                1,
                }}>

                  {/* Team color accent bar — hard split for dual-role members */}
                  <div style={{
                    height:     2,
                    flexShrink: 0,
                    background: secondRgb
                      ? `linear-gradient(90deg, rgba(${teamRgb},0.9) 0 50%, rgba(${secondRgb},0.9) 50% 100%)`
                      : `linear-gradient(90deg, rgba(${teamRgb},0.9) 0%, rgba(${teamRgb},0.2) 100%)`,
                  }} />

                  {/* Split border — left half primary team, right half the other.
                      Masking a gradient down to a ring is the only way to get a
                      two-tone border that follows the rounded corners. */}
                  {showSplitRing && (
                    <div style={{
                      position:            'absolute',
                      inset:                0,
                      borderRadius:         12,
                      padding:              2,
                      background:          `linear-gradient(90deg, rgba(${teamRgb},0.85) 0 50%, rgba(${secondRgb},0.85) 50% 100%)`,
                      WebkitMask:          'linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0)',
                      WebkitMaskComposite: 'xor',
                      mask:                'linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0)',
                      maskComposite:       'exclude',
                      pointerEvents:       'none',
                      zIndex:               3,
                    }} />
                  )}

                  {/* Photo background — uniform people-photo zoom from /config */}
                  {photo && (
                    <div style={{
                      position:           'absolute',
                      inset:               0,
                      backgroundImage:    `url('${photo}')`,
                      backgroundSize:     'cover',
                      backgroundPosition: 'center top',
                      transform:          `scale(${peopleCfg.photoScale})`,
                      transformOrigin:    'center top',
                      opacity:             0.08,
                      filter:             'saturate(0.2) brightness(0.5)',
                      pointerEvents:      'none',
                    }} />
                  )}

                  {isOffline ? (
                    /* ── Offline state ── */
                    <>
                      {/* Top row: RF position label (always visible) */}
                      <div style={{
                        display:        'flex',
                        justifyContent: 'flex-start',
                        alignItems:     'center',
                        padding:        '4px 8px 0',
                        flexShrink:      0,
                        position:       'relative',
                        zIndex:          1,
                        pointerEvents:  'none',
                      }}>
                        <span style={{
                          fontSize:    10,
                          fontWeight:  700,
                          color:       '#00D4FF',
                          fontFamily: 'ui-monospace, monospace',
                          letterSpacing: '0.05em',
                          overflow:    'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace:  'nowrap',
                          maxWidth:    BOX - 16,
                        }}>
                          {rfKey ?? formatPositionLabel(member.position, member.team)}
                        </span>
                      </div>

                      <div style={{
                        flex:           1,
                        display:        'flex',
                        flexDirection:  'column',
                        alignItems:     'center',
                        justifyContent: 'center',
                        pointerEvents:  'none',
                      }}>
                        <div style={{ fontSize: 9, fontWeight: 800, color: 'rgba(255,255,255,0.45)', letterSpacing: '0.14em', textTransform: 'uppercase' }}>
                          NO LINK
                        </div>
                        <div style={{ fontSize: 20, fontWeight: 800, color: '#fff', marginTop: 3, letterSpacing: '-0.3px', maxWidth: BOX - 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'center' }}>
                          {firstName}
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      {/* ── Top row: RF key + battery % ── */}
                      <div style={{
                        display:        'flex',
                        justifyContent: 'space-between',
                        alignItems:     'center',
                        padding:        '4px 8px 0',
                        flexShrink:      0,
                        position:       'relative',
                        zIndex:          1,
                        pointerEvents:  'none',
                      }}>
                        <span style={{
                          fontSize:    10,
                          fontWeight:  700,
                          color:       '#00D4FF',
                          fontFamily: 'ui-monospace, monospace',
                          letterSpacing: '0.05em',
                          overflow:    'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace:  'nowrap',
                          maxWidth:    (BOX / 2) - 10,
                        }}>
                          {rfKey ?? '—'}
                        </span>
                        {battery !== null && (
                          <span style={{
                            fontSize:    10,
                            fontWeight:  700,
                            color:       battClr,
                            fontFamily: 'ui-monospace, monospace',
                          }}>
                            {battery}%
                          </span>
                        )}
                      </div>

                      {/* ── Hero name / initials ── */}
                      <div style={{
                        flex:           1,
                        display:        'flex',
                        alignItems:     'center',
                        justifyContent: 'center',
                        padding:        '0 8px',
                        position:       'relative',
                        zIndex:          1,
                        pointerEvents:  'none',
                      }}>
                        <div style={{ textAlign: 'center' }}>
                          <div style={{
                            fontSize:      hwName ? 16 : 20,
                            fontWeight:    800,
                            color:         '#fff',
                            letterSpacing: '-0.3px',
                            lineHeight:     1.1,
                            overflow:      'hidden',
                            textOverflow:  'ellipsis',
                            whiteSpace:    'nowrap',
                            maxWidth:       BOX - 16,
                          }}>
                            {hwName?.slice(0, 8) ?? firstName}
                          </div>
                          <div style={{
                            fontSize:      secondRole ? 10 : 12,
                            letterSpacing: '0.04em',
                            marginTop:     2,
                            overflow:      'hidden',
                            textOverflow:  'ellipsis',
                            whiteSpace:    'nowrap',
                            maxWidth:       BOX - 16,
                          }}>
                            <span style={{ color: `rgba(${teamRgb},0.65)` }}>
                              {formatPositionLabel(member.position, member.team)}
                            </span>
                            {secondRole && (
                              <>
                                <span style={{ color: 'rgba(255,255,255,0.25)', padding: '0 3px' }}>·</span>
                                <span style={{ color: `rgba(${secondRgb},0.75)` }}>
                                  {formatPositionLabel(secondRole.position, secondRole.team)}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* ── Bottom: battery bar + signal bar ── */}
                      <div style={{
                        padding:       '0 8px 7px',
                        flexShrink:     0,
                        display:       'flex',
                        flexDirection: 'column',
                        gap:            3,
                        position:      'relative',
                        zIndex:         1,
                        pointerEvents: 'none',
                      }}>
                        {battery !== null && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                            {/* Battery fill bar */}
                            <div style={{
                              flex:         1,
                              height:       5,
                              background:  'rgba(255,255,255,0.08)',
                              borderRadius: 3,
                              overflow:    'hidden',
                            }}>
                              <div style={{
                                height:       '100%',
                                width:        `${battery}%`,
                                background:    battClr,
                                borderRadius:  3,
                                transition:   'width 0.8s ease, background-color 0.6s ease',
                              }} />
                            </div>
                            {/* Lifetime readout */}
                            {lifetime !== null && (
                              <span style={{
                                fontSize:    9,
                                fontWeight:  700,
                                color:       battClr,
                                fontFamily: 'ui-monospace, monospace',
                                lineHeight:  1,
                                flexShrink:  0,
                                opacity:     0.9,
                              }}>
                                {lifetime}m
                              </span>
                            )}
                          </div>
                        )}

                        {/* Signal fill bar — reads zero (empty) when mic is off. */}
                        <div style={{
                          height:       4,
                          background:  'rgba(0,212,255,0.12)',
                          borderRadius: 2,
                          overflow:    'hidden',
                        }}>
                          {dispSignal !== null && (
                            <div style={{
                              height:       '100%',
                              width:        `${dispSignal}%`,
                              background:  'rgba(0,212,255,0.75)',
                              borderRadius: 2,
                              transition:  'width 0.4s ease',
                            }} />
                          )}
                        </div>

                        {/* Frequency line — subtle mic-setup reference. */}
                        {freqMhz && (
                          <div style={{
                            fontSize:      7,
                            fontWeight:    600,
                            letterSpacing: '0.04em',
                            color:         'rgba(255,255,255,0.30)',
                            fontFamily:   'ui-monospace, monospace',
                            textAlign:    'right',
                            lineHeight:    1,
                          }}>
                            {freqMhz} MHz
                          </div>
                        )}
                      </div>

                      {/* MIC OFF pill — clear amber indicator; name/RF info stays intact. */}
                      {isMuted && (
                        <div style={{
                          position:      'absolute',
                          top:            4,
                          right:          4,
                          pointerEvents: 'none',
                          zIndex:         4,
                          background:    'rgba(245,158,11,0.92)',
                          borderRadius:   4,
                          padding:       '1px 4px',
                        }}>
                          <span style={{
                            fontSize:      7,
                            fontWeight:    900,
                            letterSpacing: '0.1em',
                            color:         '#1a1205',
                            textTransform: 'uppercase',
                          }}>
                            MIC OFF
                          </span>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Hover tooltip */}
                {isHovered && (hwName || rfKey) && (
                  <div style={{
                    position:             'absolute',
                    top:                   PUCK_H + 10,
                    left:                 '50%',
                    transform:            'translateX(-50%)',
                    background:           'rgba(4, 8, 18, 0.96)',
                    backdropFilter:       'blur(8px)',
                    WebkitBackdropFilter: 'blur(8px)',
                    border:               '1px solid rgba(0,212,255,0.18)',
                    borderRadius:          8,
                    padding:              '6px 10px',
                    minWidth:              130,
                    textAlign:            'center',
                    pointerEvents:        'none',
                    zIndex:                100,
                    whiteSpace:           'nowrap',
                  }}>
                    <div style={{ fontSize: 9, color: 'rgba(0,212,255,0.55)', letterSpacing: '0.1em', marginBottom: 3, textTransform: 'uppercase' }}>
                      Hardware
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: '#fff' }}>
                      {hwName ?? '—'}
                    </div>
                    {battery !== null && (
                      <div style={{ fontSize: 8, color: battClr, marginTop: 4, fontFamily: 'monospace' }}>
                        {battery}% {lifetime !== null ? `· ${lifetime}m` : ''}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {/* View indicator — hidden in fullscreen */}
          {!fullscreen && (
            <div style={{
              position:      'absolute',
              bottom:         14,
              left:          '50%',
              transform:     'translateX(-50%)',
              background:    'rgba(0,0,0,0.45)',
              color:         'rgba(255,255,255,0.38)',
              fontSize:       12,
              padding:       '4px 14px',
              borderRadius:   20,
              pointerEvents: 'none',
              letterSpacing: '0.07em',
              whiteSpace:    'nowrap',
              zIndex:         1,
            }}>
              {reversed ? '🎤 STAGE VIEW — audience is in front of you' : '🎭 AUDIENCE VIEW'}
            </div>
          )}
        </div>
      </div>

      {/* Collapsed tab — click to re-open the picker */}
      {!fullscreen && groupedItems.length > 0 && !pickerOpen && (
        <button
          onClick={togglePicker}
          className="fixed bottom-4 right-4 z-40 px-3 py-2 bg-zinc-950/95 backdrop-blur-md border border-zinc-800 rounded-lg shadow-2xl text-zinc-300 hover:text-white hover:bg-zinc-900 transition-colors flex items-center gap-2"
          title="Show plan items"
        >
          <span className="text-cyan-400 text-base leading-none">‹</span>
          <span className="text-[10px] font-bold tracking-widest uppercase">Plan Items</span>
        </button>
      )}

      {/* Text-label styling toolbar — admin-only, top-center when a label is selected */}
      {!fullscreen && selectedTextId && (() => {
        const t = textLabels.find(x => x.id === selectedTextId);
        if (!t) return null;
        return (
          <div className="fixed top-3 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 bg-zinc-950/95 backdrop-blur-md border border-zinc-800 rounded-lg shadow-2xl px-3 py-2 text-xs text-zinc-300">
            <label className="flex items-center gap-1.5">
              <span className="text-zinc-500 text-[10px] tracking-widest uppercase">Size</span>
              <input
                type="number"
                min={8}
                max={200}
                value={t.fontSize}
                onChange={e => updateTextProps(t.id, { fontSize: Math.max(8, Math.min(200, Number(e.target.value) || t.fontSize)) })}
                className="w-14 bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5"
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="text-zinc-500 text-[10px] tracking-widest uppercase">Font</span>
              <input
                type="color"
                value={t.fontColor}
                onChange={e => updateTextProps(t.id, { fontColor: e.target.value })}
                className="w-7 h-6 bg-transparent border border-zinc-700 rounded cursor-pointer"
              />
            </label>
            <span className="w-px h-5 bg-zinc-800" />
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={t.bgEnabled}
                onChange={e => updateTextProps(t.id, { bgEnabled: e.target.checked })}
                className="accent-cyan-500"
              />
              <span className="text-zinc-500 text-[10px] tracking-widest uppercase">BG</span>
            </label>
            <label className={`flex items-center gap-1.5 ${t.bgEnabled ? '' : 'opacity-40 pointer-events-none'}`}>
              <input
                type="color"
                value={t.bgColor}
                onChange={e => updateTextProps(t.id, { bgColor: e.target.value })}
                className="w-7 h-6 bg-transparent border border-zinc-700 rounded cursor-pointer"
              />
            </label>
            <label className={`flex items-center gap-1.5 ${t.bgEnabled ? '' : 'opacity-40 pointer-events-none'}`}>
              <span className="text-zinc-500 text-[10px] tracking-widest uppercase">Opacity</span>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(t.bgOpacity * 100)}
                onChange={e => updateTextProps(t.id, { bgOpacity: Number(e.target.value) / 100 })}
                className="w-24 accent-cyan-500"
              />
              <span className="w-7 text-right tabular-nums text-zinc-500">{Math.round(t.bgOpacity * 100)}%</span>
            </label>
            <button
              onClick={() => setSelectedTextId(null)}
              className="ml-1 text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 w-6 h-6 rounded flex items-center justify-center text-base leading-none"
              title="Done"
            >
              ×
            </button>
          </div>
        );
      })()}

      {/* PCO item picker — admin-only, floats at bottom-right of the viewport */}
      {!fullscreen && groupedItems.length > 0 && pickerOpen && (
        <div className="fixed bottom-4 right-4 z-40 w-72 max-h-[60vh] flex flex-col bg-zinc-950/95 backdrop-blur-md border border-zinc-800 rounded-lg shadow-2xl">
          <div className="px-3 py-2 border-b border-zinc-800 flex items-center justify-between gap-2">
            <span className="text-zinc-500 text-[10px] font-bold tracking-widest uppercase">
              Plan Items
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={handleSelectDefault}
                className={`text-[10px] font-bold tracking-widest uppercase px-2 py-0.5 rounded transition-colors ${
                  activeSceneId === 'default'
                    ? 'bg-indigo-700 text-white'
                    : 'text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800'
                }`}
              >
                Default
              </button>
              <button
                onClick={togglePicker}
                className="text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 w-6 h-6 rounded flex items-center justify-center text-base leading-none"
                title="Hide panel"
              >
                ×
              </button>
            </div>
          </div>
          <div className="overflow-y-auto flex-1 p-2 space-y-2">
            {groupedItems.map(group => (
              <div key={group.header}>
                <div className="text-[9px] font-bold tracking-widest uppercase text-zinc-600 px-1 pb-1">
                  {group.header}
                </div>
                <div className="space-y-0.5">
                  {group.items.map(item => {
                    const sceneId = `pco:${item.id}`;
                    const active  = activeSceneId === sceneId;
                    const accent  = item.itemType === 'song' ? 'text-cyan-400' : 'text-zinc-400';
                    return (
                      <button
                        key={item.id}
                        onClick={() => handleSelectItem(item)}
                        className={`w-full text-left text-xs px-2 py-1 rounded transition-colors ${
                          active
                            ? 'bg-indigo-900 text-indigo-100 border border-indigo-700'
                            : 'border border-transparent hover:bg-zinc-900 text-zinc-300'
                        }`}
                      >
                        <span className={active ? '' : accent}>{item.title || '(untitled)'}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Legend — hidden in fullscreen */}
      {!fullscreen && (
        <div className="mt-3 px-1 space-y-1.5">
          {(['Vocalists', 'Band'] as const).map(team => {
            const teamMembers = members.filter(m => m.team === team);
            if (teamMembers.length === 0) return null;
            return (
              <div key={team} className="flex flex-wrap items-center gap-1.5">
                <span className="text-zinc-600 text-[10px] font-bold uppercase tracking-widest w-16 shrink-0">
                  {team}
                </span>
                {teamMembers.map(m => {
                  const pk  = getPosKey(m);
                  const lbl = m.micAssignment ? `${m.micAssignment} · ${m.name}` : m.position;
                  return (
                    <button
                      key={pk}
                      onClick={() => setSelected(s => (s === pk ? null : pk))}
                      className={`text-xs px-2.5 py-1 rounded-full border font-medium transition-colors ${
                        selected === pk
                          ? 'bg-amber-400 border-amber-300 text-amber-900'
                          : 'bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700'
                      }`}
                    >
                      {lbl}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
