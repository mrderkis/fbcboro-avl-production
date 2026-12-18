'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  COLORS, COLOR_HEX, MAX_NAME, GENERIC_EVENT, GENERIC_KEY, dm7Status, isGeneric, isPlaceholderName, linkLabel, listSummary, pickTables, ql5Status, resolve, resolveLink, resolveQl5Name, rxStatus,
  type Color, type ConsoleNamesDoc, type ConsoleNamesSettings, type EventKind, type Link, type NameTables, type PcoStatus,
  type SavedList, type SavedListSummary, type SlotStatus, type StatusMap, type UpcomingEvent,
} from '@/lib/consoleNames/model';
import type { TargetId, TargetReport } from '@/lib/consoleNames/push';
import type { UpcomingInfo } from '@/lib/consoleNames/upcoming';
import {
  copyConsoleListToLive, createConsoleList, deleteConsoleList, fillConsoleListFromPco, fillConsoleNamesFromPco,
  importConsoleNamesFromSheet, loadAllConsoleLists, loadConsoleList, previewConsolePush, pushConsoleNamesNow, saveConsoleList,
  saveConsoleNames, saveConsoleNamesSettings, setConsoleEventHidden,
} from '@/app/actions/consoleNames';

type Tab = 'dm7In' | 'dm7Out' | 'ql5In' | 'ql5Out' | 'rx';
const TABS: { id: Tab; label: string }[] = [
  { id: 'dm7In', label: 'DM7 Inputs' },
  { id: 'dm7Out', label: 'DM7 Mix / Matrix' },
  { id: 'ql5In', label: 'QL5 Inputs' },
  { id: 'ql5Out', label: 'QL5 Mixes (IEM)' },
  { id: 'rx', label: 'Receivers' },
];

const TARGETS: { id: TargetId; label: string; sub: string }[] = [
  { id: 'foh', label: 'DM7 FOH', sub: '192.168.120.10' },
  { id: 'afv', label: 'DM7 AFV (Broadcast)', sub: '192.168.120.11' },
  { id: 'mon', label: 'QL5 Monitors', sub: '192.168.111.10' },
  { id: 'rx', label: 'RF Receivers', sub: 'EW-DX 1–8' },
];

const fmt = (iso?: string) =>
  iso ? new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never';

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** GENERIC has no date. */
const fmtDay = (iso: string) => !iso ? 'Any event' :
  new Date(iso).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

const LIVE = 'live';

const KIND_LABEL: Record<EventKind | 'live', string> = { live: 'This week', worship: 'Worship', special: 'Special', generic: 'Generic' };
const KIND_COLOR: Record<EventKind | 'live', string> = {
  live: 'text-emerald-400', worship: 'text-sky-400', special: 'text-fuchsia-400', generic: 'text-orange-400',
};

// ─── Small pieces ─────────────────────────────────────────────────────────────

function Btn({ children, onClick, disabled, variant = 'ghost', title }: {
  children: ReactNode; onClick: () => void; disabled?: boolean; variant?: 'primary' | 'ghost' | 'danger'; title?: string;
}) {
  const cls = {
    primary: 'bg-zinc-200 text-zinc-950 hover:bg-white',
    ghost: 'border border-zinc-700 text-zinc-300 hover:bg-zinc-800',
    danger: 'bg-amber-500 text-zinc-950 hover:bg-amber-400',
  }[variant];
  return (
    <button onClick={onClick} disabled={disabled} title={title}
      className={`text-xs font-bold tracking-wide px-3 py-1.5 rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${cls}`}>
      {children}
    </button>
  );
}

// PCO status borders — same colors the Matrix uses (green accepted, yellow
// waiting), plus red for declined.
const STATUS_STYLE: Record<PcoStatus, { border: string; dot: string; word: string }> = {
  C: { border: 'border-green-500', dot: 'bg-green-500', word: 'accepted' },
  U: { border: 'border-yellow-400', dot: 'bg-yellow-400', word: 'no answer yet' },
  D: { border: 'border-red-500 border-dashed', dot: 'bg-red-500', word: 'declined' },
};

function NameInput({ value, onChange, readOnly, placeholder, dim, status }: {
  value: string; onChange?: (v: string) => void; readOnly?: boolean; placeholder?: string; dim?: boolean;
  status?: SlotStatus;
}) {
  const over = value.length > MAX_NAME;
  const st = status ? STATUS_STYLE[status.status] : null;
  const border = st ? `border-2 ${st.border}` : over ? 'border-red-500' : 'border-zinc-800';
  return (
    <input
      value={value}
      placeholder={status?.status === 'D' && !value ? 'declined' : placeholder}
      title={status ? `${status.person} — ${st!.word} (${status.position})` : undefined}
      readOnly={readOnly || !onChange}
      onChange={(e) => onChange?.(e.target.value)}
      className={`w-28 bg-zinc-900 border rounded px-2 py-0.5 font-mono text-sm outline-none focus:border-zinc-400 placeholder:text-red-400/70
        ${border} ${over ? 'text-red-300' : ''}
        ${dim ? 'text-zinc-400 italic' : 'text-white'}
        ${readOnly || !onChange ? 'cursor-default' : ''}`}
    />
  );
}

function ColorPick({ value, auto, onChange, disabled }: {
  value: Color; auto?: Color; onChange?: (c: Color) => void; disabled?: boolean;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-3 h-3 rounded-sm shrink-0 border border-black/40" style={{ background: COLOR_HEX[value] }} />
      <select
        value={auto ?? value}
        disabled={disabled || !onChange}
        onChange={(e) => onChange?.(e.target.value as Color)}
        className="bg-zinc-900 border border-zinc-800 rounded text-xs text-zinc-300 px-1 py-0.5 disabled:opacity-70"
      >
        {COLORS.map((c) => <option key={c} value={c}>{c}</option>)}
      </select>
      {auto && <span className="text-[10px] text-zinc-500" title={`${auto} when named, Off when blank`}>auto</span>}
    </div>
  );
}

function Len({ s }: { s: string }) {
  return <span className={`font-mono text-xs ${s.length > MAX_NAME ? 'text-red-400 font-bold' : 'text-zinc-600'}`}>{s.length}</span>;
}

function LinkChip({ link, onUnlink, readOnly }: { link: Link | number; onUnlink?: () => void; readOnly?: boolean }) {
  return (
    <button
      disabled={readOnly}
      onClick={onUnlink}
      title={readOnly ? `Follows ${linkLabel(link)}` : `Follows ${linkLabel(link)} — click to type your own name instead`}
      className="text-[10px] font-bold text-sky-400 bg-sky-950/60 border border-sky-900 rounded px-1.5 py-0.5 hover:bg-sky-900 disabled:hover:bg-sky-950/60"
    >
      ↪ {linkLabel(link)}
    </button>
  );
}

function RelinkChip({ link, onRelink, readOnly }: { link: Link | number; onRelink: () => void; readOnly?: boolean }) {
  if (readOnly) return null;
  return (
    <button onClick={onRelink} title={`Follow ${linkLabel(link)} again`}
      className="text-[10px] text-zinc-500 border border-zinc-800 rounded px-1.5 py-0.5 hover:text-sky-300 hover:border-sky-900">
      relink {linkLabel(link)}
    </button>
  );
}

/** What the console has now, when a compare found it different. */
function Live({ v }: { v?: string }) {
  if (v === undefined) return null;
  return <div className="text-[10px] text-amber-400 font-mono mt-0.5" title="On the console now">now: {v === '' ? '(blank)' : v}</div>;
}

// ─── Weeks side by side ───────────────────────────────────────────────────────

/** One name as the console shows it. `sub` is the AFV name when it differs from FOH. */
interface Cell { name: string; color: Color; sub?: string; subColor?: Color }

/** Row key → what the console shows, for one tab of one week's names. */
function cellsFor(tab: Tab, t: NameTables): Map<string, Cell> {
  const r = resolve(t);
  const m = new Map<string, Cell>();
  if (tab === 'dm7In') {
    for (const x of r.dm7In) m.set(String(x.ch), { name: x.foh, color: x.color, sub: x.afv !== x.foh ? x.afv : undefined });
  } else if (tab === 'dm7Out') {
    for (const x of r.dm7Out) {
      const differs = x.afv !== x.foh || x.afvColor !== x.fohColor;
      m.set(x.id, { name: x.foh, color: x.fohColor, sub: differs ? x.afv : undefined, subColor: differs ? x.afvColor : undefined });
    }
  } else if (tab === 'ql5In') {
    for (const x of r.ql5In) m.set(x.id, { name: x.name, color: x.color });
  } else if (tab === 'ql5Out') {
    for (const x of r.ql5Out) m.set(x.id, { name: x.name, color: x.color });
  } else {
    for (const x of r.rx) m.set(`${x.receiver}.${x.channel}`, { name: x.name, color: 'Off' });
  }
  return m;
}

const sameCell = (a: Cell, b: Cell) =>
  a.name === b.name && a.color === b.color && a.sub === b.sub && a.subColor === b.subColor;

/** A name as a colored console strip. Outlined amber when it changed from the week before. */
function Strip({ cell, changed, was }: { cell?: Cell; changed?: boolean; was?: Cell }) {
  if (!cell) return <span className="text-zinc-700 text-xs">—</span>;
  const empty = !cell.name || cell.name === 'NA' || isPlaceholderName(cell.name);
  const tint = (c: Color) => (c === 'Off' ? '#18181b' : `${COLOR_HEX[c]}33`);
  const tip = [
    `${cell.name || '(blank)'} · ${cell.color}`,
    cell.sub !== undefined ? `AFV: ${cell.sub || '(blank)'} · ${cell.subColor ?? cell.color}` : '',
    changed && was ? `Before: ${was.name || '(blank)'} · ${was.color}` : '',
  ].filter(Boolean).join('\n');
  return (
    <div title={tip}
      className={`rounded-sm border-l-[4px] px-1.5 py-[3px] font-mono text-[11px] leading-tight whitespace-nowrap overflow-hidden ${changed ? 'ring-1 ring-amber-400' : ''}`}
      style={{ borderLeftColor: COLOR_HEX[cell.color], background: tint(cell.color) }}>
      <span className={empty ? 'text-zinc-500 italic' : 'text-white'}>{cell.name || '·'}</span>
      {cell.sub !== undefined && (
        <div className="text-[9px] text-zinc-400 border-l-2 pl-1 mt-px" style={{ borderLeftColor: COLOR_HEX[cell.subColor ?? cell.color] }}>
          AFV {cell.sub || '·'}
        </div>
      )}
    </div>
  );
}

/** A week in the side-by-side view: This week, or an upcoming event that has a saved list. */
interface Col {
  key: string;
  kind: 'live' | EventKind;
  title: string;
  date?: string;
  past?: boolean;
  /** Undefined while the saved lists are still loading. */
  tables?: NameTables;
}

const SIDE_KEY = 'consoleNames.sideBySide';

// ─── Main ─────────────────────────────────────────────────────────────────────

export default function ConsoleNamesClient({ initial, pcoStatus: liveStatus, upcoming, initialLists }: {
  initial: ConsoleNamesDoc | null;
  pcoStatus: StatusMap;
  upcoming: UpcomingInfo;
  initialLists: SavedListSummary[];
}) {
  /** This week's document as last saved — settings and push history live here. */
  const [live, setLive] = useState<ConsoleNamesDoc | null>(initial);
  /** What's open: LIVE (This week) or an upcoming event's key / saved list id. */
  const [sel, setSel] = useState<string>(LIVE);
  /** The open saved list, when sel isn't LIVE and the event has one. */
  const [list, setList] = useState<SavedList | null>(null);
  const [lists, setLists] = useState<SavedListSummary[]>(initialLists);
  const [pcoStatus, setPcoStatus] = useState<StatusMap>(liveStatus);
  /** Baseline of the names being edited, for "unsaved". */
  const [saved, setSaved] = useState<NameTables | null>(initial ? clone(pickTables(initial)) : null);
  /** The editor: This week's doc, or This week's doc with a saved list's names in it. */
  const [doc, setDoc] = useState<ConsoleNamesDoc | null>(initial ? clone(initial) : null);
  const [createFrom, setCreateFrom] = useState<string>(LIVE);
  const [createPco, setCreatePco] = useState(true);
  const [upcomingEvents, setUpcomingEvents] = useState<UpcomingEvent[]>(upcoming.events);
  const [showHidden, setShowHidden] = useState(false);
  const [tab, setTab] = useState<Tab>('dm7In');
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [reports, setReports] = useState<TargetReport[] | null>(null);
  /** The week the push dialog is for — the open one, or any column of the side-by-side view. */
  const [pushFor, setPushFor] = useState<{ key: string; listId?: string; title: string; date?: string } | null>(null);
  /** The push dialog's own preview (kept apart from `reports`, which marks the open editor). */
  const [preview, setPreview] = useState<TargetReport[] | null>(null);
  const [targets, setTargets] = useState<TargetId[]>(['foh', 'afv', 'mon', 'rx']);
  const [pushed, setPushed] = useState<TargetReport[] | null>(null);
  /** Show the other weeks beside the editor, condensed. Remembered per browser. */
  const [sideBySide, setSideBySide] = useState(false);
  /** Every saved list's names, for the side-by-side columns. Loaded when first needed. */
  const [fullLists, setFullLists] = useState<Record<string, SavedList> | null>(null);

  useEffect(() => {
    // After hydration: the server render can't see localStorage.
    if (localStorage.getItem(SIDE_KEY) === '1') setSideBySide(true); // eslint-disable-line react-hooks/set-state-in-effect
  }, []);
  useEffect(() => {
    if (!sideBySide || fullLists) return;
    let gone = false;
    void loadAllConsoleLists().then((r) => {
      if (gone) return;
      if (r.ok) setFullLists(Object.fromEntries(r.data.map((l) => [l.id, l])));
      else setMsg({ ok: false, text: r.error });
    });
    return () => { gone = true; };
  }, [sideBySide, fullLists]);
  const toggleSide = () => setSideBySide((v) => {
    localStorage.setItem(SIDE_KEY, v ? '0' : '1');
    return !v;
  });

  const dirty = useMemo(
    () => !!doc && !!saved && JSON.stringify(pickTables(doc)) !== JSON.stringify(saved),
    [doc, saved],
  );
  const onList = sel !== LIVE;
  // Saved lists always live on this server, so they're editable in either mode.
  const readOnly = !doc || (onList ? !list : doc.settings.primary === 'sheet');
  const listId = onList ? list?.id : undefined;

  // The event strip: upcoming events, then saved lists whose event has passed.
  const events: (UpcomingEvent & { past?: boolean })[] = useMemo(() => {
    const keys = new Set(upcomingEvents.map((e) => e.key));
    const old = lists.filter((l) => !keys.has(l.id) && l.id !== GENERIC_KEY).map((l) => ({
      key: l.id, kind: l.kind, planId: l.planId, title: l.title, date: l.date, past: true,
    }));
    return [GENERIC_EVENT, ...upcomingEvents, ...old];
  }, [upcomingEvents, lists]);
  const hiddenCount = events.filter((e) => e.hidden).length;
  const selEvent = onList ? events.find((e) => e.key === sel) : undefined;
  const listOf = (key: string) => lists.find((l) => l.id === key);

  // target|label → value on the hardware, for rows a compare found different.
  const onHardware = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of reports ?? []) for (const c of r.changes) m.set(`${r.target}|${c.label}`, c.from);
    return m;
  }, [reports]);
  const lv = (t: TargetId, label: string) => onHardware.get(`${t}|${label}`);

  /** A fresh copy of This week's doc came back from the server. */
  const loaded = (d: ConsoleNamesDoc) => {
    setLive(d);
    if (!onList) { setSaved(clone(pickTables(d))); setDoc(clone(d)); }
    // Editing a saved list: keep its names, take the new settings / history.
    else setDoc((cur) => (cur ? { ...clone(d), ...pickTables(cur) } : cur));
  };

  /** Open a saved list in the editor. */
  const openList = (l: SavedList, st: StatusMap) => {
    setList(l);
    setPcoStatus(st);
    setSaved(clone(pickTables(l)));
    setDoc(live ? { ...clone(live), ...clone(pickTables(l)) } : null);
    setReports(null);
    setLists((xs) => [...xs.filter((x) => x.id !== l.id), listSummary(l)].sort((a, b) => a.date.localeCompare(b.date)));
    setFullLists((m) => (m ? { ...m, [l.id]: l } : m));
  };

  const select = (key: string) => {
    if (key === sel) return;
    if (dirty && !confirm('Discard your unsaved edits?')) return;
    setSel(key);
    setMsg(null);
    setReports(null);
    setList(null);
    if (key === LIVE) {
      setPcoStatus(liveStatus);
      if (live) { setSaved(clone(pickTables(live))); setDoc(clone(live)); }
      return;
    }
    setSaved(null);
    setDoc(null);
    setCreateFrom(LIVE);
    setCreatePco(true);
    if (listOf(key)) void run('open', () => loadConsoleList(key), (r) => { openList(r.list, r.status); });
  };

  async function run<T>(label: string, fn: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>, onOk: (d: T) => string | void) {
    setBusy(label);
    setMsg(null);
    try {
      const r = await fn();
      if (!r.ok) setMsg({ ok: false, text: r.error });
      else {
        const text = onOk(r.data);
        if (text) setMsg({ ok: true, text });
      }
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }

  const edit = (fn: (d: ConsoleNamesDoc) => void) => setDoc((d) => {
    if (!d) return d;
    const n = clone(d);
    fn(n);
    return n;
  });

  const doImport = () => {
    if (dirty && !confirm('Discard your unsaved edits and load the Google Sheet?')) return;
    if (live?.settings.primary === 'server' && !confirm('Replace every name here with what is in the Google Sheet now?')) return;
    void run('import', importConsoleNamesFromSheet, (d) => { loaded(d); setReports(null); return 'Loaded from the Google Sheet.'; });
  };
  const doPco = () => {
    if (dirty && !confirm('Discard your unsaved edits and fill PCO names?')) return;
    if (list) {
      void run('pco', () => fillConsoleListFromPco(list.id), (r) => {
        openList(r.list, r.status);
        return `Filled PCO names for ${fmtDay(list.date)} (vocals 49–60, electrics, band IEMs) from its PCO roster and saved. Review, then push when you’re ready.`;
      });
      return;
    }
    void run('pco', fillConsoleNamesFromPco, (d) => { loaded(d); return 'Filled this week’s PCO names (vocals 49–60, electrics, band IEMs). Review, then push.'; });
  };
  const doSave = () => {
    if (!doc) return;
    if (list) {
      void run('save', () => saveConsoleList({ ...list, ...pickTables(doc) }), (l) => { openList(l, pcoStatus); return 'Saved.'; });
      return;
    }
    void run('save', () => saveConsoleNames(doc), (d) => { loaded(d); return 'Saved.'; });
  };

  const doCreate = (ev: UpcomingEvent) => {
    const fill = createPco && !isGeneric(ev);
    void run('create', () => createConsoleList(ev, createFrom, fill), (r) => {
      openList(r.list, r.status);
      return `List created for ${ev.title}${fill ? ' with that week’s PCO names' : ''}. Edit, save, then push when you’re ready.`;
    });
  };
  const doHide = (key: string, hidden: boolean) =>
    run('hide', () => setConsoleEventHidden(key, hidden), () => {
      setUpcomingEvents((xs) => xs.map((e) => (e.key === key ? { ...e, hidden } : e)));
      if (hidden && !showHidden) select(LIVE);
    });
  const doDelete = () => {
    if (!list || !confirm(`Delete the saved list for ${list.title} (${fmtDay(list.date)})?`)) return;
    void run('delete', () => deleteConsoleList(list.id), () => {
      setLists((xs) => xs.filter((x) => x.id !== list.id));
      setFullLists((m) => {
        if (!m) return m;
        const { [list.id]: _gone, ...rest } = m; // eslint-disable-line @typescript-eslint/no-unused-vars
        return rest;
      });
      setList(null);
      setSaved(null);
      setDoc(null);
      setReports(null);
      return 'List deleted.';
    });
  };
  const doCopyToLive = () => {
    if (!list) return;
    if (dirty) { setMsg({ ok: false, text: 'Save your edits first.' }); return; }
    if (!confirm(`Replace This week’s names with the ${list.title} list?\n\nThis changes what the hourly sync, auto-push and the mic board use. Nothing is sent to the consoles.`)) return;
    void run('copy', () => copyConsoleListToLive(list.id), (d) => {
      setLive(d);
      return `This week’s names are now the ${list.title} list.`;
    });
  };
  const doSettings = (s: ConsoleNamesSettings) => {
    if (s.primary !== live?.settings.primary) {
      const q = s.primary === 'server'
        ? 'Make the production server the source of truth?\n\nThe latest Google Sheet names are copied in first. After this, edit names here; the hourly PCO sync fills vocals here and the mic board reads receivers from here.'
        : 'Make the Google Sheet the source of truth again?\n\nEdits made here will be replaced by the sheet on the next refresh or push.';
      if (!confirm(q)) return;
    }
    void run('settings', () => saveConsoleNamesSettings(s), (d) => { loaded(d); });
  };
  const doCompare = () => run('compare', () => previewConsolePush(['foh', 'afv', 'mon', 'rx'], listId), (r) => {
    setReports(r);
    const n = r.reduce((a, x) => a + x.changes.length, 0);
    const down = r.filter((x) => !x.reachable).map((x) => x.label);
    return `${n} difference${n === 1 ? '' : 's'} found${down.length ? ` · unreachable: ${down.join(', ')}` : ''}. Differences show in amber.`;
  });

  /** Preview a push for the dialog; when it's the open week, also mark the editor. */
  const runPreview = (key: string, lid: string | undefined, tg: TargetId[]) =>
    run('compare', () => previewConsolePush(tg, lid), (r) => {
      setPreview(r);
      if (key === sel) setReports(r);
    });

  /** Open the push dialog for a week: the open one by default, or another column's. */
  const openPush = (key: string = sel) => {
    if (key === sel && dirty) { setMsg({ ok: false, text: 'Save your edits before pushing.' }); return; }
    const lid = key === LIVE ? undefined : key;
    const ev = lid ? events.find((e) => e.key === lid) : undefined;
    if (lid && !listOf(lid)) return;
    setPushFor(lid
      ? { key, listId: lid, title: ev?.title ?? listOf(lid)!.title, date: ev?.date ?? listOf(lid)!.date }
      : { key, title: 'This week', date: upcoming.thisWeek?.date });
    setPushed(null);
    setPreview(null);
    void runPreview(key, lid, targets);
  };
  const doPush = () => {
    if (!pushFor) return;
    const { key, listId: lid } = pushFor;
    return run('push', () => pushConsoleNamesNow(targets, lid), ({ doc: d, reports: r, list: l }) => {
      setPushed(r);
      loaded(d);
      if (l) {
        if (list?.id === l.id) setList(l);
        setLists((xs) => xs.map((x) => (x.id === l.id ? { ...x, lastPush: l.lastPush } : x)));
      }
      if (key === sel) setReports(null);
      return d.lastPush?.text;
    });
  };
  const turnOffAutoPush = () => live && doSettings({ ...live.settings, autoPush: false });

  /** Whichever names were pushed last are the ones on the consoles now. */
  const isOnConsoles = (key: string): boolean => {
    if (!live?.lastPush) return false;
    if (key === LIVE) return !live.lastPush.list;
    const l = listOf(key);
    return !!l?.lastPush && l.lastPush.at === live.lastPush.at;
  };

  // ── Side-by-side columns: This week, then every upcoming event with a list, by date ──
  const cols: Col[] = useMemo(() => {
    const out: Col[] = [{
      key: LIVE, kind: 'live', title: upcoming.thisWeek?.title ?? 'This week', date: upcoming.thisWeek?.date,
      tables: (sel === LIVE ? doc : null) ?? live ?? undefined,
    }];
    const later: Col[] = [];
    for (const e of events) {
      if (e.key !== sel && (e.past || (e.hidden && !showHidden))) continue;
      if (!lists.some((l) => l.id === e.key)) continue;
      later.push({
        key: e.key, kind: e.kind, title: e.title, date: e.date, past: e.past,
        tables: (e.key === sel && list ? doc : null) ?? fullLists?.[e.key],
      });
    }
    // By date, GENERIC (no date) last.
    later.sort((a, b) => Number(a.kind === 'generic') - Number(b.kind === 'generic') || (a.date ?? '').localeCompare(b.date ?? ''));
    return [...out, ...later];
  }, [upcoming.thisWeek, sel, doc, live, events, lists, list, showHidden, fullLists]);
  const colCells = useMemo(() => cols.map((c) => (c.tables ? cellsFor(tab, c.tables) : null)), [cols, tab]);

  // ── Empty state ──
  if (!live) {
    return (
      <div className="flex-1 bg-zinc-950 text-white p-10">
        <h1 className="text-lg font-bold tracking-tight">CONSOLE NAMES</h1>
        <p className="text-zinc-400 text-sm mt-2 max-w-xl">
          Nothing here yet. Load the current names from the Google Sheet to start. This copies the sheet’s DM7, QL5 and receiver names, including which cells follow which. It writes nothing to the consoles.
        </p>
        <div className="mt-4"><Btn variant="primary" onClick={doImport} disabled={!!busy}>{busy ? 'Loading…' : 'Import from Google Sheet'}</Btn></div>
        {msg && <p className={`mt-3 text-sm ${msg.ok ? 'text-emerald-400' : 'text-red-400'}`}>{msg.text}</p>}
      </div>
    );
  }

  const q = filter.trim().toLowerCase();
  const hit = (...xs: (string | number | undefined | null)[]) => !q || xs.some((x) => String(x ?? '').toLowerCase().includes(q));
  const s = live.settings;
  const th = 'text-left text-[10px] font-bold tracking-widest text-zinc-500 uppercase px-2 py-2 border-b border-zinc-800 bg-zinc-950 sticky top-0 z-10';
  const td = 'px-2 py-1 align-top border-b border-zinc-900';

  // Tables render from `view`; they're only shown when `doc` is open.
  const view = doc ?? live;

  // ── Side by side: every other week as a condensed column beside the editor ──
  const side = sideBySide && !!doc;
  const sideCols = side ? cols.map((c, i) => ({ c, i })).filter(({ c }) => c.key !== sel) : [];
  const sideHeads = sideCols.map(({ c }) => {
    const on = isOnConsoles(c.key);
    return (
      <th key={c.key} className={`${th} border-l border-zinc-800 align-bottom normal-case tracking-normal font-normal w-[7.5rem] min-w-[7.5rem] max-w-[7.5rem]`}>
        <button onClick={() => select(c.key)} disabled={!!busy} title={`Open ${c.title} in the editor`}
          className="block w-full text-left rounded hover:bg-zinc-900 -mx-1 px-1 disabled:opacity-50">
          <div className="flex items-center gap-1 text-[9px] font-bold tracking-widest uppercase">
            <span className={KIND_COLOR[c.kind]}>{KIND_LABEL[c.kind]}</span>
            {on && <span className="text-amber-300" title="These names are on the consoles now">●</span>}
          </div>
          <div className="text-[11px] text-white font-semibold truncate">{c.title}</div>
          <div className="text-[10px] text-zinc-500" suppressHydrationWarning>{c.date ? fmtDay(c.date) : ''}</div>
        </button>
        <button onClick={() => openPush(c.key)} disabled={!!busy || !c.tables}
          title={on ? 'Already the names on the consoles — push again to resend any differences' : `Push ${c.title} to the consoles`}
          className="mt-1 w-full text-[10px] font-bold tracking-wide rounded px-1.5 py-0.5 bg-amber-500/90 text-zinc-950 hover:bg-amber-400 disabled:opacity-40">
          Push…
        </button>
      </th>
    );
  });
  const sideCells = (k: string) => sideCols.map(({ c, i }) => {
    const cell = colCells[i]?.get(k);
    // GENERIC isn't a week in the run, so its changes are measured against This week.
    const was = c.kind === 'generic' ? colCells[0]?.get(k) : i > 0 ? colCells[i - 1]?.get(k) : undefined;
    return (
      <td key={c.key} className={`${td} border-l border-zinc-900 w-[7.5rem] min-w-[7.5rem] max-w-[7.5rem]`}>
        {colCells[i] ? <Strip cell={cell} was={was} changed={!!cell && !!was && !sameCell(cell, was)} />
          : <span className="text-zinc-700 text-xs">…</span>}
      </td>
    );
  });
  // ── Tables ──
  const tables: Record<Tab, ReactNode> = {
    dm7In: (
      <table className={side ? "" : "w-full"}>
        <thead><tr>
          <th className={th}>CH</th><th className={th}>Block</th><th className={th}>DM7-FOH Name</th><th className={th}>DM7-AFV Name</th>
          <th className={th}>Color</th><th className={th}>Max-8</th>{!side && <th className={th}>Notes</th>}{sideHeads}
        </tr></thead>
        <tbody>
          {view.dm7In.map((r, i) => {
            const afv = r.afv ?? r.foh;
            if (!hit(r.ch, r.foh, afv, r.block, r.note)) return null;
            return (
              <tr key={r.ch} className="hover:bg-zinc-900/50">
                <td className={`${td} font-mono text-zinc-400`}>{r.ch}</td>
                <td className={`${td} text-[11px] text-zinc-500 whitespace-nowrap`}>{r.block}</td>
                <td className={td}>
                  <div className="flex items-center gap-1.5">
                    <NameInput value={r.foh} readOnly={readOnly} status={dm7Status(view, pcoStatus, r.ch)} onChange={(v) => edit((d) => { d.dm7In[i].foh = v; })} />
                    {r.pco && <span className="text-[9px] font-bold text-emerald-400" title="Filled from PCO by the hourly sync">PCO</span>}
                  </div>
                  <Live v={lv('foh', `CH ${r.ch} name`)} />
                </td>
                <td className={td}>
                  <div className="flex items-center gap-1.5">
                    <NameInput value={afv} dim={r.afv === null} readOnly={readOnly}
                      status={afv === r.foh ? dm7Status(view, pcoStatus, r.ch) : undefined}
                      onChange={(v) => edit((d) => { d.dm7In[i].afv = v; })} />
                    {r.afv === null
                      ? <span className="text-[10px] text-zinc-600" title="Same as FOH">= FOH</span>
                      : !readOnly && <button className="text-[10px] text-zinc-500 hover:text-sky-300" onClick={() => edit((d) => { d.dm7In[i].afv = null; })}>= FOH</button>}
                  </div>
                  <Live v={lv('afv', `CH ${r.ch} name`)} />
                </td>
                <td className={td}>
                  <ColorPick value={r.autoColor ? (r.foh ? r.autoColor : 'Off') : r.color} auto={r.autoColor} disabled={readOnly}
                    onChange={(c) => edit((d) => { if (d.dm7In[i].autoColor) d.dm7In[i].autoColor = c; else d.dm7In[i].color = c; })} />
                  <Live v={lv('foh', `CH ${r.ch} color`)} />
                </td>
                <td className={td}><Len s={r.foh} /></td>
                {!side && <td className={`${td} text-[11px] text-zinc-500 max-w-md`}>{r.note}</td>}
                {sideCells(String(r.ch))}
              </tr>
            );
          })}
        </tbody>
      </table>
    ),
    dm7Out: (
      <table className={side ? "" : "w-full"}>
        <thead><tr>
          <th className={th}>Output</th><th className={th}>DM7-FOH Name</th><th className={th}>FOH Color</th>
          <th className={th}>DM7-AFV Name</th><th className={th}>AFV Color</th>{!side && <th className={th}>Notes</th>}{sideHeads}
        </tr></thead>
        <tbody>
          {view.dm7Out.map((r, i) => {
            if (!hit(r.id, r.foh, r.afv, r.note)) return null;
            return (
              <tr key={r.id} className="hover:bg-zinc-900/50">
                <td className={`${td} font-mono text-zinc-400 whitespace-nowrap`}>{r.id}</td>
                <td className={td}><NameInput value={r.foh} readOnly={readOnly} onChange={(v) => edit((d) => { d.dm7Out[i].foh = v; })} /><Live v={lv('foh', `${r.id} name`)} /></td>
                <td className={td}><ColorPick value={r.fohColor} disabled={readOnly} onChange={(c) => edit((d) => { d.dm7Out[i].fohColor = c; })} /><Live v={lv('foh', `${r.id} color`)} /></td>
                <td className={td}><NameInput value={r.afv} readOnly={readOnly} onChange={(v) => edit((d) => { d.dm7Out[i].afv = v; })} /><Live v={lv('afv', `${r.id} name`)} /></td>
                <td className={td}><ColorPick value={r.afvColor} disabled={readOnly} onChange={(c) => edit((d) => { d.dm7Out[i].afvColor = c; })} /><Live v={lv('afv', `${r.id} color`)} /></td>
                {!side && <td className={`${td} text-[11px] text-zinc-500 max-w-md`}>{r.note}</td>}
                {sideCells(r.id)}
              </tr>
            );
          })}
        </tbody>
      </table>
    ),
    ql5In: (
      <table className={side ? "" : "w-full"}>
        <thead><tr>
          <th className={th}>Console CH</th><th className={th}>QL5 Name</th><th className={th}>Color</th><th className={th}>Max-8</th>{!side && <th className={th}>Notes</th>}{sideHeads}
        </tr></thead>
        <tbody>
          {view.ql5In.map((r, i) => {
            const name = resolveQl5Name(view, r);
            if (!hit(r.id, name, r.note)) return null;
            const st = r.id.startsWith('ST IN');
            return (
              <tr key={r.id} className="hover:bg-zinc-900/50">
                <td className={`${td} font-mono text-zinc-400 whitespace-nowrap`}>{r.id}</td>
                <td className={td}>
                  <div className="flex items-center gap-1.5">
                    {r.follow != null
                      ? <><NameInput value={name} dim readOnly status={ql5Status(view, pcoStatus, 'ql5In', r)} /><LinkChip link={r.follow} readOnly={readOnly}
                          onUnlink={() => edit((d) => { const x = d.ql5In[i]; x.name = name; x.brokenFollow = x.follow; x.follow = undefined; })} /></>
                      : <><NameInput value={r.name} readOnly={readOnly} status={ql5Status(view, pcoStatus, 'ql5In', r)} onChange={(v) => edit((d) => { d.ql5In[i].name = v; })} />
                          {r.brokenFollow != null && <RelinkChip link={r.brokenFollow} readOnly={readOnly}
                            onRelink={() => edit((d) => { const x = d.ql5In[i]; x.follow = x.brokenFollow; x.brokenFollow = undefined; })} />}</>}
                    {r.pco && <span className="text-[9px] font-bold text-emerald-400" title="Filled from PCO by the hourly sync">PCO</span>}
                  </div>
                  <Live v={lv('mon', st ? `${r.id} L name` : `CH ${r.id} name`)} />
                </td>
                <td className={td}>
                  <ColorPick value={r.autoColor ? (name ? r.autoColor : 'Off') : r.color} auto={r.autoColor} disabled={readOnly}
                    onChange={(c) => edit((d) => { if (d.ql5In[i].autoColor) d.ql5In[i].autoColor = c; else d.ql5In[i].color = c; })} />
                  <Live v={lv('mon', st ? `${r.id} L color` : `CH ${r.id} color`)} />
                </td>
                <td className={td}><Len s={name} /></td>
                {!side && <td className={`${td} text-[11px] text-zinc-500 max-w-md`}>{r.note}</td>}
                {sideCells(r.id)}
              </tr>
            );
          })}
        </tbody>
      </table>
    ),
    ql5Out: (
      <table className={side ? "" : "w-full"}>
        <thead><tr>
          <th className={th}>Output</th><th className={th}>Name Sent</th><th className={th}>Color</th><th className={th}>Max-8</th><th className={th}>Position</th>{sideHeads}
        </tr></thead>
        <tbody>
          {view.ql5Out.map((r, i) => {
            const name = resolveQl5Name(view, r);
            if (!hit(r.id, name, r.position)) return null;
            return (
              <tr key={r.id} className="hover:bg-zinc-900/50">
                <td className={`${td} font-mono text-zinc-400 whitespace-nowrap`}>{r.id}</td>
                <td className={td}>
                  <div className="flex items-center gap-1.5">
                    {r.follow != null
                      ? <><NameInput value={name} dim readOnly status={ql5Status(view, pcoStatus, 'ql5Out', r)} /><LinkChip link={r.follow} readOnly={readOnly}
                          onUnlink={() => edit((d) => { const x = d.ql5Out[i]; x.name = name; x.brokenFollow = x.follow; x.follow = undefined; })} /></>
                      : <><NameInput value={r.name} readOnly={readOnly} status={ql5Status(view, pcoStatus, 'ql5Out', r)} onChange={(v) => edit((d) => { d.ql5Out[i].name = v; })} />
                          {r.brokenFollow != null && <RelinkChip link={r.brokenFollow} readOnly={readOnly}
                            onRelink={() => edit((d) => { const x = d.ql5Out[i]; x.follow = x.brokenFollow; x.brokenFollow = undefined; })} />}</>}
                    {r.pco && <span className="text-[9px] font-bold text-emerald-400" title="Filled from PCO by the hourly sync">PCO</span>}
                  </div>
                  <Live v={lv('mon', `${r.id} name`)} />
                </td>
                <td className={td}>
                  <ColorPick value={r.autoColor ? (name ? r.autoColor : 'Off') : r.color} auto={r.autoColor} disabled={readOnly}
                    onChange={(c) => edit((d) => { if (d.ql5Out[i].autoColor) d.ql5Out[i].autoColor = c; else d.ql5Out[i].color = c; })} />
                  <Live v={lv('mon', `${r.id} color`)} />
                </td>
                <td className={td}><Len s={name} /></td>
                <td className={`${td} text-xs text-zinc-400`}>{r.position}</td>
                {sideCells(r.id)}
              </tr>
            );
          })}
        </tbody>
      </table>
    ),
    rx: (
      <table className={side ? "" : "w-full"}>
        <thead><tr>
          <th className={th}>Receiver</th><th className={th}>Channel</th><th className={th}>Usual</th><th className={th}>DM7 CH</th>
          <th className={th}>Name This Week</th><th className={th}>Initials</th><th className={th}>IEM Mix</th>{sideHeads}
        </tr></thead>
        <tbody>
          {view.rx.map((r, i) => {
            const name = r.follow ? (resolveLink(view, r.follow) || 'NA') : r.name;
            if (!hit(r.receiver, r.usual, name, r.initials, r.iemMix)) return null;
            return (
              <tr key={`${r.receiver}.${r.channel}`} className="hover:bg-zinc-900/50">
                <td className={`${td} font-mono text-zinc-400`}>RX {r.receiver}</td>
                <td className={`${td} font-mono text-zinc-400`}>CH {r.channel}</td>
                <td className={`${td} font-mono text-zinc-300`}>{r.usual}</td>
                <td className={`${td} text-xs text-zinc-500`}>{r.dm7ch}</td>
                <td className={td}>
                  <div className="flex items-center gap-1.5">
                    {r.follow
                      ? <><NameInput value={name} dim readOnly status={rxStatus(view, pcoStatus, r)} /><LinkChip link={r.follow} readOnly={readOnly}
                          onUnlink={() => edit((d) => { const x = d.rx[i]; x.name = name; x.brokenFollow = x.follow; x.follow = undefined; })} /></>
                      : <><NameInput value={r.name} readOnly={readOnly} onChange={(v) => edit((d) => { d.rx[i].name = v; })} />
                          {r.brokenFollow && <RelinkChip link={r.brokenFollow} readOnly={readOnly}
                            onRelink={() => edit((d) => { const x = d.rx[i]; x.follow = x.brokenFollow; x.brokenFollow = undefined; })} />}</>}
                  </div>
                  <Live v={lv('rx', `RX ${r.receiver} ch ${r.channel} (${r.usual})`)} />
                </td>
                <td className={td}>
                  <input value={r.initials} readOnly={readOnly} onChange={(e) => edit((d) => { d.rx[i].initials = e.target.value.toUpperCase(); })}
                    className="w-14 bg-zinc-900 border border-zinc-800 rounded px-2 py-0.5 font-mono text-sm text-white outline-none focus:border-zinc-400" />
                </td>
                <td className={`${td} text-xs text-zinc-400`}>{r.iemMix}</td>
                {sideCells(`${r.receiver}.${r.channel}`)}
              </tr>
            );
          })}
        </tbody>
      </table>
    ),
  };

  const diffCount = (t: Tab): number => {
    if (!reports) return 0;
    const prefix: Record<Tab, (l: string, tg: TargetId) => boolean> = {
      dm7In: (l, tg) => (tg === 'foh' || tg === 'afv') && l.startsWith('CH '),
      dm7Out: (l, tg) => (tg === 'foh' || tg === 'afv') && /^(MIX|MTRX)/.test(l),
      ql5In: (l, tg) => tg === 'mon' && /^(CH |ST IN)/.test(l),
      ql5Out: (l, tg) => tg === 'mon' && /^(MIX|MTRX)/.test(l),
      rx: (_, tg) => tg === 'rx',
    };
    return reports.reduce((a, r) => a + r.changes.filter((c) => prefix[t](c.label, r.target)).length, 0);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-zinc-950 text-white">
      {/* ── Header ── */}
      <header className="px-5 pt-4 pb-3 border-b border-zinc-800 space-y-3">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="font-bold text-lg tracking-tight">CONSOLE NAMES</h1>
            <p className="text-zinc-500 text-xs mt-0.5">
              DM7 FOH · DM7 AFV · QL5 · EW-DX receivers — pushed directly over RCP / SSC (no Companion needed).
            </p>
            <p className="text-zinc-600 text-[11px] mt-1" suppressHydrationWarning>
              {list ? <>
                {list.title} list · saved {fmt(list.updatedAt)}<> · PCO fill: {fmt(list.lastPco)}</> · Last pushed: {list.lastPush
                  ? <span className={list.lastPush.ok ? 'text-zinc-400' : 'text-amber-400'} title={list.lastPush.text}>{fmt(list.lastPush.at)}</span>
                  : 'never'}
              </> : <>
                Sheet import: {fmt(live.lastImport)} · PCO fill: {fmt(live.lastPco)} · Last push: {live.lastPush
                  ? <span className={live.lastPush.ok ? 'text-zinc-400' : 'text-amber-400'} title={live.lastPush.text}>
                      {fmt(live.lastPush.at)} ({live.lastPush.by}{live.lastPush.list ? ` · ${live.lastPush.list} list` : ''})
                    </span>
                  : 'never'}
              </>}
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {!onList && <Btn onClick={doImport} disabled={!!busy} title="Copy every name from the Google Sheet into this page">
              {busy === 'import' ? 'Importing…' : 'Import from Sheet'}
            </Btn>}
            {!readOnly && !(list && isGeneric(list)) && (
              <Btn onClick={doPco} disabled={!!busy}
                title={list ? 'Fill this event’s vocalists, electric guitars and band IEM names from its own PCO roster' : 'Fill this week’s vocalists, electric guitars and band IEM names from PCO'}>
                {busy === 'pco' ? 'Filling…' : 'Fill from PCO'}
              </Btn>
            )}
            {!readOnly && <Btn variant="primary" onClick={doSave} disabled={!dirty || !!busy}>{busy === 'save' ? 'Saving…' : dirty ? 'Save' : 'Saved'}</Btn>}
            {doc && <>
              <Btn onClick={doCompare} disabled={!!busy} title="Read the consoles and receivers and highlight what's different. Writes nothing.">
                {busy === 'compare' && !pushFor ? 'Reading…' : 'Compare with Consoles'}
              </Btn>
              <Btn variant="danger" onClick={() => openPush()} disabled={!!busy}>{list ? 'Push This List…' : 'Push to Consoles…'}</Btn>
            </>}
            {list && <>
              <Btn onClick={doCopyToLive} disabled={!!busy || s.primary === 'sheet'}
                title={s.primary === 'sheet' ? 'Switch Source of truth to This Server to use a saved list as This week’s names' : 'Make these This week’s names (what auto-push and the mic board use). Sends nothing.'}>
                {busy === 'copy' ? 'Copying…' : 'Use as This Week'}
              </Btn>
              <Btn onClick={doDelete} disabled={!!busy}>Delete</Btn>
            </>}
          </div>
        </div>

        {/* Events: This week, upcoming worship weeks + special events, past saved lists */}
        <div className="space-y-1">
          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {[{ key: LIVE } as { key: string }, ...events.filter((e) => showHidden || !e.hidden || e.key === sel)].map((e) => {
              const isLive = e.key === LIVE;
              const ev = isLive ? null : (e as (typeof events)[number]);
              const l = isLive ? null : listOf(e.key);
              const active = sel === e.key;
              return (
                <button key={e.key} onClick={() => select(e.key)} disabled={!!busy && !active}
                  className={`shrink-0 text-left rounded-md border px-2.5 py-1.5 min-w-[8.5rem] transition-colors disabled:opacity-50
                    ${active ? 'border-zinc-300 bg-zinc-800' : 'border-zinc-800 hover:bg-zinc-900'} ${ev?.past ? 'opacity-60' : ''}`}>
                  <div className="flex items-center gap-1.5 text-[10px] font-bold tracking-widest uppercase">
                    {isLive
                      ? <span className="text-emerald-400">This week</span>
                      : <span className={KIND_COLOR[ev!.kind]}>{KIND_LABEL[ev!.kind]}</span>}
                    {ev?.past && <span className="text-zinc-500">past</span>}
                    {ev?.hidden && <span className="text-zinc-500">hidden</span>}
                    {(() => {
                      if (isOnConsoles(e.key)) return <span className="ml-auto text-amber-300" title={`On the consoles · pushed ${fmt(live.lastPush!.at)}`}>● on consoles</span>;
                      if (isLive) return null;
                      return l
                        ? <span className="ml-auto text-emerald-400" title={l.lastPush ? `List ready · pushed ${fmt(l.lastPush.at)}` : 'List ready'}>{l.lastPush ? '● pushed' : '● ready'}</span>
                        : <span className="ml-auto text-zinc-600">no list</span>;
                    })()}
                  </div>
                  <div className="text-xs text-white font-semibold truncate max-w-[12rem]" suppressHydrationWarning>
                    {isLive ? (upcoming.thisWeek?.title ?? 'Current names') : ev!.title}
                  </div>
                  <div className="text-[11px] text-zinc-500" suppressHydrationWarning>
                    {isLive ? (upcoming.thisWeek ? `${fmtDay(upcoming.thisWeek.date)} · hourly sync` : 'Hourly sync / auto-push') : isGeneric(ev!) ? 'Funerals, anything else' : fmtDay(ev!.date)}
                  </div>
                </button>
              );
            })}
          </div>
          <p className="text-[10px] text-zinc-600" suppressHydrationWarning>
            Worship weeks come from the Matrix (as of {fmt(upcoming.worshipAsOf)}) · Special Events for the next 6 weeks, checked hourly (as of {fmt(upcoming.specialAsOf)}).
            Saved lists are only sent when you push them.
            {hiddenCount > 0 && <> · <button className="underline hover:text-zinc-300" onClick={() => setShowHidden((v) => !v)}>
              {showHidden ? 'hide' : 'show'} {hiddenCount} not-needed event{hiddenCount === 1 ? '' : 's'}
            </button></>}
          </p>
        </div>

        {/* Settings */}
        <div className="flex items-center gap-5 flex-wrap text-xs">
          <div className="flex items-center gap-2">
            <span className="text-zinc-500 font-bold tracking-widest uppercase text-[10px]">Source of truth</span>
            <div className="flex rounded-md overflow-hidden border border-zinc-700">
              {(['sheet', 'server'] as const).map((p) => (
                <button key={p} disabled={!!busy}
                  onClick={() => s.primary !== p && doSettings({ ...s, primary: p })}
                  className={`px-3 py-1 font-bold ${s.primary === p ? 'bg-zinc-200 text-zinc-950' : 'text-zinc-400 hover:bg-zinc-800'}`}>
                  {p === 'sheet' ? 'Google Sheet' : 'This Server'}
                </button>
              ))}
            </div>
          </div>
          {s.primary === 'server' && (
            <label className="flex items-center gap-1.5 text-zinc-400 cursor-pointer">
              <input type="checkbox" checked={s.autoPco} disabled={!!busy} onChange={(e) => doSettings({ ...s, autoPco: e.target.checked })} />
              Fill PCO names hourly
            </label>
          )}
          <label className="flex items-center gap-1.5 text-zinc-400 cursor-pointer" title="After the hourly update, push changed names to all consoles and receivers">
            <input type="checkbox" checked={s.autoPush} disabled={!!busy} onChange={(e) => {
              if (e.target.checked && isOnConsoles(GENERIC_KEY)
                && !confirm('GENERIC is on the consoles now. Turn auto-push back on? At the top of the next hour This week’s names will replace it.')) return;
              doSettings({ ...s, autoPush: e.target.checked });
            }} />
            Auto-push hourly
          </label>
          {isOnConsoles(GENERIC_KEY) && !s.autoPush && (
            <span className="text-orange-300 font-bold" title="Pushing GENERIC turned auto-push off">
              GENERIC is on the consoles · auto-push paused
            </span>
          )}
          <span className="text-zinc-600">
            {s.primary === 'sheet'
              ? 'Read-only here: names come from the Google Sheet (refreshed hourly and before every push).'
              : 'Edit here. The mic board reads receiver names from this page.'}
          </span>
        </div>

        {/* PCO status legend — one count per person, not per console row */}
        {(() => {
          const people = new Map<string, PcoStatus>();
          for (const v of Object.values(pcoStatus)) people.set(v.person, v.status);
          const n = (k: PcoStatus) => [...people.values()].filter((x) => x === k).length;
          if (!people.size) return null;
          return (
            <div className="flex items-center gap-4 flex-wrap text-[11px] text-zinc-400">
              <span className="text-zinc-500 font-bold tracking-widest uppercase text-[10px]">PCO</span>
              {(['C', 'U', 'D'] as const).map((k) => (
                <span key={k} className="flex items-center gap-1.5">
                  <span className={`w-2.5 h-2.5 rounded-full ${STATUS_STYLE[k].dot}`} />
                  {n(k)} {STATUS_STYLE[k].word}
                </span>
              ))}
              <span className="text-zinc-600">Border on a name = that person’s answer in PCO. Hover for who.</span>
            </div>
          );
        })()}

        {msg && <p className={`text-sm ${msg.ok ? 'text-emerald-400' : 'text-red-400'}`}>{msg.text}</p>}

        {/* Tabs + filter */}
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex gap-1">
            {TABS.map((t) => {
              const n = diffCount(t.id);
              return (
                <button key={t.id} onClick={() => setTab(t.id)}
                  className={`px-3 py-1 rounded text-[11px] font-bold tracking-widest uppercase ${tab === t.id ? 'bg-zinc-800 text-white' : 'text-zinc-500 hover:text-zinc-300 hover:bg-zinc-900'}`}>
                  {t.label}{n > 0 && <span className="ml-1.5 text-amber-400">{n}</span>}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-3">
          <button onClick={toggleSide} disabled={!doc}
            title="Show every week that has a list beside this one, as condensed name strips. Click a week to open it; Push… sends that week to the consoles."
            className={`px-3 py-1 rounded text-[11px] font-bold tracking-widest uppercase border disabled:opacity-40
              ${sideBySide ? 'border-sky-700 bg-sky-950/60 text-sky-300' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300 hover:bg-zinc-900'}`}>
            {sideBySide ? '▦ Weeks side by side' : '▦ Show weeks side by side'}
          </button>
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter…"
            className="w-48 bg-zinc-900 border border-zinc-800 rounded px-2 py-1 text-xs outline-none focus:border-zinc-500" />
          </div>
        </div>
        {side && (
          <p className="text-[10px] text-zinc-600">
            Editing the week highlighted above; the other weeks with a list sit to the right as they’ll look on the console.
            <span className="text-amber-400"> Amber outline</span> = changed from the week before. Click a week’s name to edit it, or Push… to send it.
          </p>
        )}
      </header>

      <div className="flex-1 min-h-0 overflow-auto px-5 pb-10">
        {doc ? tables[tab]
          : busy === 'open' ? <p className="text-sm text-zinc-400 mt-6">Opening list…</p>
          : selEvent && (
            <div className="mt-6 max-w-xl rounded-lg border border-zinc-800 bg-zinc-900/60 p-5 space-y-3">
              <h2 className="font-bold">No input list for {selEvent.title} yet</h2>
              {isGeneric(selEvent) ? (
                <p className="text-xs text-zinc-400">
                  One list for a funeral, wedding or anything else that isn’t a PCO plan. Start it from an existing set of
                  names and edit it. When you push it, auto-push hourly is turned off so This week’s names don’t replace it.
                </p>
              ) : (
                <p className="text-xs text-zinc-400" suppressHydrationWarning>
                  {fmtDay(selEvent.date)} · {selEvent.kind === 'special' ? 'Special Event' : 'Worship Center'}.
                  Start one from an existing set of names, edit it, and push it to the consoles yourself when it’s time.
                  It’s never pushed automatically.
                </p>
              )}
              <label className="flex items-center gap-2 text-sm">
                <span className="text-zinc-400">Start from</span>
                <select value={createFrom} onChange={(e) => setCreateFrom(e.target.value)}
                  className="bg-zinc-900 border border-zinc-700 rounded text-sm px-2 py-1">
                  <option value={LIVE}>This week’s names</option>
                  {lists.map((l) => <option key={l.id} value={l.id}>{l.title} · {fmtDay(l.date)}</option>)}
                </select>
              </label>
              {!isGeneric(selEvent) && (
                <label className="flex items-center gap-2 text-sm text-zinc-300 cursor-pointer">
                  <input type="checkbox" checked={createPco} onChange={(e) => setCreatePco(e.target.checked)} />
                  Fill this event’s own PCO names (vocals 49–60, electrics, band IEMs)
                </label>
              )}
              <div className="flex items-center gap-2">
                <Btn variant="primary" onClick={() => doCreate(selEvent)} disabled={!!busy}>{busy === 'create' ? 'Creating…' : 'Create list'}</Btn>
                {isGeneric(selEvent) ? null : selEvent.hidden
                  ? <Btn onClick={() => doHide(selEvent.key, false)} disabled={!!busy}>Unhide</Btn>
                  : <Btn onClick={() => doHide(selEvent.key, true)} disabled={!!busy} title="Hide this event from the strip">Not needed — hide</Btn>}
              </div>
            </div>
          )}
      </div>

      {/* ── Push dialog ── */}
      {pushFor && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-6" onClick={() => !busy && setPushFor(null)}>
          <div className="bg-zinc-900 border border-zinc-700 rounded-xl w-full max-w-3xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-zinc-800">
              <h2 className="font-bold" suppressHydrationWarning>
                {pushFor.key === GENERIC_KEY
                  ? 'Push the GENERIC list to consoles'
                  : pushFor.listId
                  ? `Push the ${pushFor.title} list (${fmtDay(pushFor.date!)}) to consoles`
                  : `Push This week’s names${pushFor.date ? ` (${fmtDay(pushFor.date)})` : ''} to consoles`}
              </h2>
              <p className="text-xs text-zinc-500 mt-1">
                Each device is read first; only names and colors that differ are sent.
                {!pushFor.listId && s.primary === 'sheet' && ' The Google Sheet was re-read for this preview.'}
                {pushFor.key !== sel && ' This is the saved copy of that week, not what is open in the editor.'}
              </p>
              {pushFor.key === GENERIC_KEY && (
                <div className="mt-2 rounded-md border border-orange-600/60 bg-orange-950/40 px-3 py-2 text-xs text-orange-200">
                  Pushing GENERIC turns <b>Auto-push hourly</b> off{s.autoPush ? '' : ' (it’s already off)'}, so This week’s names
                  won’t be pushed back over it. Turn auto-push back on when the event is over.
                </div>
              )}
              {pushFor.listId && pushFor.key !== GENERIC_KEY && s.autoPush && (
                <div className="mt-2 flex items-center gap-3 rounded-md border border-amber-600/60 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                  <span>Auto-push is on: at the top of the next hour This week’s names will be pushed back over this list.</span>
                  <Btn onClick={turnOffAutoPush} disabled={!!busy}>Turn off auto-push</Btn>
                </div>
              )}
              <div className="flex gap-4 mt-3 flex-wrap">
                {TARGETS.map((t) => (
                  <label key={t.id} className="flex items-center gap-1.5 text-sm cursor-pointer">
                    <input type="checkbox" checked={targets.includes(t.id)} disabled={!!busy}
                      onChange={(e) => {
                        const next = e.target.checked ? [...targets, t.id] : targets.filter((x) => x !== t.id);
                        setTargets(next);
                        setPushed(null);
                        if (next.length) void runPreview(pushFor.key, pushFor.listId, next);
                        else setPreview([]);
                      }} />
                    {t.label} <span className="text-zinc-600 text-xs">{t.sub}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-auto px-5 py-3 space-y-4">
              {busy === 'compare' && <p className="text-sm text-zinc-400">Reading consoles…</p>}
              {(pushed ?? preview ?? []).filter((r) => targets.includes(r.target)).map((r) => (
                <div key={r.target}>
                  <div className="flex items-baseline gap-2">
                    <h3 className="font-bold text-sm">{r.label}</h3>
                    <span className="text-xs text-zinc-500">{r.address}</span>
                    <span className={`text-xs ml-auto ${!r.reachable || r.error ? 'text-red-400' : 'text-zinc-400'}`}>
                      {!r.reachable ? `Unreachable — ${r.error ?? ''}`
                        : pushed ? `${r.sent ?? 0} sent${r.failed?.length ? `, ${r.failed.length} failed` : ''}${r.error ? ` · ${r.error}` : ''}`
                        : `${r.changes.length} change${r.changes.length === 1 ? '' : 's'} of ${r.checked} checked${r.error ? ` · ${r.error}` : ''}`}
                    </span>
                  </div>
                  {r.failed?.map((f) => <p key={f} className="text-xs text-red-400 font-mono">{f}</p>)}
                  {r.changes.length > 0 && (
                    <table className="w-full mt-1 text-xs font-mono">
                      <tbody>
                        {r.changes.map((c) => (
                          <tr key={c.label} className="border-b border-zinc-800/60">
                            <td className="py-0.5 pr-3 text-zinc-500 whitespace-nowrap">{c.label}</td>
                            <td className="py-0.5 pr-3 text-zinc-400">{c.from || '(blank)'}</td>
                            <td className="py-0.5 pr-3 text-zinc-600">→</td>
                            <td className="py-0.5 text-white">{c.to || '(blank)'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              ))}
            </div>

            <div className="px-5 py-3 border-t border-zinc-800 flex items-center justify-end gap-2">
              {msg && pushed && <span className={`text-xs mr-auto ${msg.ok ? 'text-emerald-400' : 'text-red-400'}`}>{pushed.every((r) => r.reachable && !r.failed?.length) ? 'Done.' : 'Finished with problems — see above.'}</span>}
              <Btn onClick={() => setPushFor(null)} disabled={busy === 'push'}>{pushed ? 'Close' : 'Cancel'}</Btn>
              {!pushed && (() => {
                const n = (preview ?? []).filter((r) => targets.includes(r.target)).reduce((a, r) => a + r.changes.length, 0);
                return (
                  // Nothing differs: still allow it, so these names become the
                  // ones on record as "on consoles" (mic board + monitor2 plan
                  // follow that) — the push itself sends nothing.
                  <Btn variant="danger" disabled={!!busy || !preview || targets.length === 0}
                    onClick={() => {
                      const ask = n === 0
                        ? 'The consoles already match. Mark these names as the ones on the consoles (mic board and plan order follow)? Nothing is sent.'
                        : `Send ${n} change${n === 1 ? '' : 's'} to the selected consoles/receivers now?`;
                      if (confirm(ask)) void doPush();
                    }}>
                    {busy === 'push' ? 'Pushing…' : n === 0 ? 'Already on consoles · set as current' : `Push ${n} change${n === 1 ? '' : 's'}`}
                  </Btn>
                );
              })()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
