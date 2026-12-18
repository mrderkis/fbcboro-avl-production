/**
 * Console names — the server-side copy of the Google Sheet's naming tabs.
 *
 * The sheet ("DM7 / QL5 Master IO") is where channel, bus and receiver names
 * have lived; Companion reads its "foh-afv-mon" tab and pushes the names to the
 * consoles over Yamaha RCP. Companion keeps losing its Google sign-in, so this
 * keeps the same matrix on the production server and pushes it directly.
 *
 * The shape follows the sheet's source tabs (DM7_Inputs, DM7_Buses, QL5_Inputs,
 * QL5_Mixes, RF_IEM), including the cells that are formulas there:
 *   - DM7 AFV name follows the FOH name unless typed over       (afv: null)
 *   - QL5 vocal inputs and vocal IEM mixes follow a DM7 channel (follow)
 *   - Receiver names follow a DM7 channel or a QL5 mix, "NA" when blank
 *   - Some colors are "Yellow when named, Off when blank"       (autoColor)
 *
 * Pure data + pure functions only: safe to import from client components.
 */

import type { PcoPlanItem } from '../pco';

/** Colors as the sheet writes them. Each console's own spelling is mapped on push. */
export const COLORS = [
  'Off', 'Purple', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Cyan', 'Magenta',
] as const;
export type Color = (typeof COLORS)[number];

/** Swatch colors for the UI. */
export const COLOR_HEX: Record<Color, string> = {
  Off: '#3f3f46',
  Purple: '#8b5cf6',
  Red: '#ef4444',
  Orange: '#f97316',
  Yellow: '#eab308',
  Green: '#22c55e',
  Blue: '#3b82f6',
  Cyan: '#06b6d4',
  Magenta: '#d946ef',
};

/** Console names are 8 characters — the sheet's MAX-8 column. */
export const MAX_NAME = 8;

/** Where a linked name comes from. */
export type Link =
  | { dm7: number }        // the DM7 FOH name of input channel n
  | { ql5Mix: string };    // a QL5 output's name, e.g. "MIX 7"

export interface Dm7Input {
  ch: number;              // 1–120
  block: string;           // "C · Vocals"
  foh: string;
  /** null = same as FOH (the sheet's =C{row}). */
  afv: string | null;
  color: Color;
  /** When set, color is this while named and Off while blank. */
  autoColor?: Color;
  /** Filled by the PCO roster sync. */
  pco?: boolean;
  note?: string;
}

export interface Dm7Output {
  id: string;              // "MIX 1"… "MIX 48", "MTRX 1"… "MTRX 12"
  foh: string;
  fohColor: Color;
  afv: string;
  afvColor: Color;
  note?: string;
}

export interface Ql5Input {
  id: string;              // "1"… "64", "ST IN 1"… "ST IN 8"
  name: string;
  /** Follows this DM7 channel's FOH name. */
  follow?: number;
  /** A link the user typed over — kept so it can be restored. */
  brokenFollow?: number;
  color: Color;
  autoColor?: Color;
  pco?: boolean;
  note?: string;
}

export interface Ql5Output {
  id: string;              // "MIX 1"… "MIX 16", "MTRX 1"… "MTRX 8"
  name: string;
  follow?: number;
  brokenFollow?: number;
  color: Color;
  autoColor?: Color;
  position: string;        // "DRUMS", "VOX ch 49"
  pco?: boolean;
}

export interface RxChannel {
  receiver: number;        // 1–8 → the Nth address in RECEIVER_IPS
  channel: 1 | 2;
  usual: string;           // "RF1", "BGV-S", "MC1", "ACO"
  dm7ch: string;           // informational: "49", "85 (patch B)"
  name: string;
  follow?: Link;
  brokenFollow?: Link;
  initials: string;
  iemMix: string;
}

export type Primary = 'server' | 'sheet';

export interface ConsoleNamesSettings {
  /**
   * server: this file is the truth. The hourly PCO sync fills it, and the mic
   *         board reads receivers from it.
   * sheet:  the Google Sheet is the truth. This file is refreshed from the
   *         sheet hourly and right before every push.
   */
  primary: Primary;
  /** In server mode, fill PCO names into this file on the hourly sync. */
  autoPco: boolean;
  /** Push changed names to the consoles and receivers after each hourly update. */
  autoPush: boolean;
}

export interface PushSummary {
  at: string;
  by: 'manual' | 'hourly';
  ok: boolean;
  text: string;
  /** Title of the saved list that was pushed; absent for This week's list. */
  list?: string;
}

export interface ConsoleNamesDoc {
  version: 1;
  updatedAt: string;
  lastImport?: string;
  lastPco?: string;
  lastPush?: PushSummary;
  settings: ConsoleNamesSettings;
  dm7In: Dm7Input[];
  dm7Out: Dm7Output[];
  ql5In: Ql5Input[];
  ql5Out: Ql5Output[];
  rx: RxChannel[];
}

/** The name tables themselves — what a push sends. */
export type NameTables = Pick<ConsoleNamesDoc, 'dm7In' | 'dm7Out' | 'ql5In' | 'ql5Out' | 'rx'>;

export const pickTables = (d: NameTables): NameTables => ({
  dm7In: d.dm7In, dm7Out: d.dm7Out, ql5In: d.ql5In, ql5Out: d.ql5Out, rx: d.rx,
});

// ─── Saved input lists for upcoming events ────────────────────────────────────

/** generic: the one GENERIC list — funerals and anything else with no PCO plan. */
export type EventKind = 'worship' | 'special' | 'generic';

/** An upcoming Worship Center week or Special Event, read off disk. */
export interface UpcomingEvent {
  /** "worship:92561280" / "special:92236499" — also the id of its saved list. */
  key: string;
  kind: EventKind;
  planId: string;
  title: string;
  /** ISO start time. */
  date: string;
  /** Marked "not needed" on the page. */
  hidden?: boolean;
}

/**
 * A full set of names prepared ahead for one event. It is never pushed by the
 * hourly job — only from the page, by hand.
 */
export interface SavedList extends NameTables {
  id: string;
  kind: EventKind;
  planId: string;
  title: string;
  date: string;
  createdAt: string;
  updatedAt: string;
  lastPco?: string;
  lastPush?: PushSummary;
  /** The event's plan order, fetched when the list is pushed — /monitor2 shows it while the list is on the consoles. */
  planItems?: PcoPlanItem[];
}

export type SavedListSummary = Omit<SavedList, keyof NameTables | 'planItems'>;

/** A saved list without its names — for menus. */
export function listSummary(l: SavedList): SavedListSummary {
  const { dm7In: _a, dm7Out: _b, ql5In: _c, ql5Out: _d, rx: _e, planItems: _f, ...rest } = l; // eslint-disable-line @typescript-eslint/no-unused-vars
  return rest;
}

export const eventKey = (kind: EventKind, planId: string): string => `${kind}:${planId}`;

/**
 * The GENERIC list: always offered, tied to no date or PCO plan. Pushing it
 * turns off auto-push, so the hourly job doesn't put This week's names back.
 */
export const GENERIC_KEY = eventKey('generic', 'generic');
export const GENERIC_EVENT: UpcomingEvent = { key: GENERIC_KEY, kind: 'generic', planId: 'generic', title: 'GENERIC', date: '' };
export const isGeneric = (x: { kind: EventKind }): boolean => x.kind === 'generic';

export const DEFAULT_SETTINGS: ConsoleNamesSettings = {
  primary: 'sheet',
  autoPco: true,
  autoPush: false,
};

// ─── Resolution (what each console should show) ───────────────────────────────

export interface Resolved {
  dm7In: { ch: number; foh: string; afv: string; color: Color }[];
  dm7Out: { id: string; foh: string; fohColor: Color; afv: string; afvColor: Color }[];
  ql5In: { id: string; name: string; color: Color }[];
  ql5Out: { id: string; name: string; color: Color }[];
  rx: { receiver: number; channel: 1 | 2; usual: string; name: string; initials: string }[];
}

/**
 * Names this server writes into a PCO-driven slot nobody is scheduled for:
 * the slot's role — "RF2", "EG1 L", "EG2", or a band IEM mix's position
 * ("DRUMS", "AG", "KEYS"…). They read as empty everywhere but the console's
 * own label: auto colors go Off, and the mic board sees a vacant mic.
 */
const PLACEHOLDER = /^(RF\s?\d{1,2}|EG[12]( [LR])?|DRUMS|BASS|AG|NORD|KEYS)$/i;
export const isPlaceholderName = (name: string): boolean => PLACEHOLDER.test(name.trim());

const auto = (name: string, color: Color, autoColor?: Color): Color =>
  autoColor ? (name && !isPlaceholderName(name) ? autoColor : 'Off') : color;

export function dm7Foh(doc: Pick<ConsoleNamesDoc, 'dm7In'>, ch: number): string {
  return doc.dm7In.find((r) => r.ch === ch)?.foh ?? '';
}

export function resolveQl5Name(doc: NameTables, row: Ql5Input | Ql5Output): string {
  return row.follow != null ? dm7Foh(doc, row.follow) : row.name;
}

export function resolveLink(doc: NameTables, link: Link): string {
  if ('dm7' in link) return dm7Foh(doc, link.dm7);
  const mix = doc.ql5Out.find((m) => m.id === link.ql5Mix);
  return mix ? resolveQl5Name(doc, mix) : '';
}

export function resolveRxName(doc: NameTables, row: RxChannel): string {
  if (!row.follow) return row.name;
  return resolveLink(doc, row.follow) || 'NA';
}

export function resolve(doc: NameTables): Resolved {
  return {
    dm7In: doc.dm7In.map((r) => ({
      ch: r.ch,
      foh: r.foh,
      afv: r.afv ?? r.foh,
      color: auto(r.foh, r.color, r.autoColor),
    })),
    dm7Out: doc.dm7Out.map((r) => ({ ...r })),
    ql5In: doc.ql5In.map((r) => {
      const name = resolveQl5Name(doc, r);
      return { id: r.id, name, color: auto(name, r.color, r.autoColor) };
    }),
    ql5Out: doc.ql5Out.map((r) => {
      const name = resolveQl5Name(doc, r);
      return { id: r.id, name, color: auto(name, r.color, r.autoColor) };
    }),
    rx: doc.rx.map((r) => ({
      receiver: r.receiver,
      channel: r.channel,
      usual: r.usual,
      name: resolveRxName(doc, r),
      initials: r.initials,
    })),
  };
}

// ─── PCO accept / decline status ──────────────────────────────────────────────

/** C accepted · U no answer yet · D declined. */
export type PcoStatus = 'C' | 'U' | 'D';

export interface SlotStatus {
  status: PcoStatus;
  person: string;
  position: string;
  /**
   * The name PCO would put in this cell. When set and the cell now says
   * something else, someone typed over it — the status no longer applies.
   * Unset for fixed names like "BASS DI" that don't carry a person's name.
   */
  pcoName?: string;
}

/** "dm7:49" / "ql5In:ST IN 1" / "ql5Out:MIX 3" → status. Built server-side. */
export type StatusMap = Record<string, SlotStatus>;

function checked(map: StatusMap, key: string, shown: string): SlotStatus | undefined {
  const s = map[key];
  if (!s) return undefined;
  return s.pcoName !== undefined && s.pcoName !== shown ? undefined : s;
}

/** Status for a DM7 input (FOH name). */
export function dm7Status(doc: NameTables, map: StatusMap, ch: number): SlotStatus | undefined {
  return checked(map, `dm7:${ch}`, dm7Foh(doc, ch));
}

/** Status for a QL5 input or output — through its link when it follows a DM7 channel. */
export function ql5Status(
  doc: NameTables, map: StatusMap, kind: 'ql5In' | 'ql5Out', row: Ql5Input | Ql5Output,
): SlotStatus | undefined {
  if (row.follow != null) return dm7Status(doc, map, row.follow);
  return checked(map, `${kind}:${row.id}`, row.name);
}

/** Status for a receiver channel — only when it follows a PCO-driven cell. */
export function rxStatus(doc: NameTables, map: StatusMap, row: RxChannel): SlotStatus | undefined {
  if (!row.follow) return undefined;
  if ('dm7' in row.follow) return dm7Status(doc, map, row.follow.dm7);
  const id = row.follow.ql5Mix;
  const mix = doc.ql5Out.find((m) => m.id === id);
  return mix ? ql5Status(doc, map, 'ql5Out', mix) : undefined;
}

export function linkLabel(link: Link | number | undefined): string {
  if (link == null) return '';
  if (typeof link === 'number') return `DM7 ${link}`;
  return 'dm7' in link ? `DM7 ${link.dm7}` : `QL5 ${link.ql5Mix}`;
}

/** Console-safe text: printable ASCII, no double quotes, max 8 characters. */
export function consoleText(s: string): string {
  return s.replace(/[^\x20-\x7E]/g, '').replace(/"/g, "'").slice(0, MAX_NAME);
}
