/**
 * Google Sheet → console-names document.
 *
 * Reads the source tabs (not "foh-afv-mon", which is only formulas over them)
 * twice — once as displayed values, once as formulas — so the cells that follow
 * another cell in the sheet keep following it here:
 *   DM7_Inputs D  "=C50"                               → AFV follows FOH
 *   any CLR cell  '=IF(C50="","Off","Yellow")'         → autoColor Yellow
 *   QL5 name      "=DM7_Inputs!C50"                    → follows DM7 ch 49
 *   RF_IEM E      '=IF(DM7_Inputs!C50="","NA",…)'      → follows DM7 ch 49
 *   RF_IEM E      '=IF(QL5_Mixes!B8="","NA",…)'        → follows QL5 MIX 7
 * Anything else is taken as a typed value.
 */

import { a1, sheetsApi } from '../googleSheetSync';
import {
  COLORS, DEFAULT_SETTINGS,
  type Color, type ConsoleNamesDoc, type Dm7Input, type Dm7Output, type Link,
  type Ql5Input, type Ql5Output, type RxChannel,
} from './model';

const RANGES = {
  dm7In: a1('DM7_Inputs', 'A2:M121'),
  dm7Out: a1('DM7_Buses', 'A2:K61'),
  ql5In: a1('QL5_Inputs', 'A2:G73'),
  ql5Out: a1('QL5_Mixes', 'A2:H25'),
  rx: a1('RF_IEM', 'A2:H17'),
};
const ORDER = Object.keys(RANGES) as (keyof typeof RANGES)[];

type Grid = string[][];

async function batchGet(spreadsheetId: string, render: 'FORMATTED_VALUE' | 'FORMULA'): Promise<Record<keyof typeof RANGES, Grid>> {
  const qs = ORDER.map((k) => `ranges=${encodeURIComponent(RANGES[k])}`).join('&');
  const resp = await sheetsApi<{ valueRanges?: { values?: Grid }[] }>(
    spreadsheetId,
    'GET',
    `/values:batchGet?${qs}&valueRenderOption=${render}`,
  );
  const out = {} as Record<keyof typeof RANGES, Grid>;
  ORDER.forEach((k, i) => { out[k] = resp.valueRanges?.[i]?.values ?? []; });
  return out;
}

const cell = (g: Grid, r: number, c: number): string => String(g[r]?.[c] ?? '').trim();

function asColor(s: string): Color {
  const hit = COLORS.find((c) => c.toLowerCase() === s.trim().toLowerCase());
  if (hit) return hit;
  if (/^sky\s*blue$/i.test(s)) return 'Cyan';
  if (/^pink$/i.test(s)) return 'Magenta';
  return 'Off';
}

/** '=IF(C50="","Off","Yellow")' → Yellow */
function autoColorOf(formula: string): Color | undefined {
  const m = /^=IF\([^=]+="",\s*"Off",\s*"(\w+)"\)$/i.exec(formula);
  return m ? asColor(m[1]) : undefined;
}

/** A DM7_Inputs!C{row} reference → DM7 channel (row − 1). */
function dm7Ref(formula: string): number | undefined {
  const m = /DM7_Inputs!\$?C\$?(\d+)/i.exec(formula);
  return m ? parseInt(m[1], 10) - 1 : undefined;
}

export async function importFromSheet(prev: ConsoleNamesDoc | null): Promise<ConsoleNamesDoc> {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) throw new Error('GOOGLE_SHEET_ID not set');

  const [v, f] = await Promise.all([
    batchGet(spreadsheetId, 'FORMATTED_VALUE'),
    batchGet(spreadsheetId, 'FORMULA'),
  ]);

  // ── DM7_Inputs: A CH, B BLOCK, C FOH, D AFV, E CLR, … K PLAN NAME, M NOTES ──
  const dm7In: Dm7Input[] = [];
  v.dm7In.forEach((_, r) => {
    const ch = parseInt(cell(v.dm7In, r, 0), 10);
    if (!ch) return;
    const afvFormula = cell(f.dm7In, r, 3);
    // Only the =C{row} formula follows FOH. A blank AFV cell with no formula
    // (e.g. ch 97) is blank on AFV.
    const followsFoh = /^=\$?C\$?\d+$/i.test(afvFormula);
    dm7In.push({
      ch,
      block: cell(v.dm7In, r, 1),
      foh: cell(v.dm7In, r, 2),
      afv: followsFoh ? null : cell(v.dm7In, r, 3),
      color: asColor(cell(v.dm7In, r, 4)),
      autoColor: autoColorOf(cell(f.dm7In, r, 4)),
      pco: (ch >= 28 && ch <= 31) || (ch >= 49 && ch <= 60) || undefined,
      note: cell(v.dm7In, r, 12) || undefined,
    });
  });

  // ── DM7_Buses: A OUTPUT, B FOH, C CLR, … I NOTES, J AFV NAME, K AFV CLR ──
  const dm7Out: Dm7Output[] = [];
  v.dm7Out.forEach((_, r) => {
    const id = cell(v.dm7Out, r, 0);
    if (!/^(MIX|MTRX)\s+\d+$/i.test(id)) return;
    dm7Out.push({
      id: id.toUpperCase(),
      foh: cell(v.dm7Out, r, 1),
      fohColor: asColor(cell(v.dm7Out, r, 2)),
      afv: cell(v.dm7Out, r, 9),
      afvColor: asColor(cell(v.dm7Out, r, 10)),
      note: cell(v.dm7Out, r, 8) || undefined,
    });
  });

  // ── QL5_Inputs: A CH, B CONSOLE CH, C NAME, D CLR, E MAX-8, F SOURCE, G NOTES ──
  const ql5In: Ql5Input[] = [];
  v.ql5In.forEach((_, r) => {
    const id = cell(v.ql5In, r, 1).toUpperCase();
    if (!/^(\d+|ST IN \d)$/.test(id)) return;
    ql5In.push({
      id,
      name: cell(v.ql5In, r, 2),
      follow: dm7Ref(cell(f.ql5In, r, 2)),
      color: asColor(cell(v.ql5In, r, 3)),
      autoColor: autoColorOf(cell(f.ql5In, r, 3)),
      pco: id === 'ST IN 1' || id === 'ST IN 2' || undefined,
      note: cell(v.ql5In, r, 6) || cell(v.ql5In, r, 5) || undefined,
    });
  });

  // ── QL5_Mixes: A OUTPUT, B NAME SENT, C CLR, D MAX-8, E POSITION ──
  const ql5Out: Ql5Output[] = [];
  const mixByRow = new Map<number, string>(); // sheet row → "MIX 7", for RF_IEM links
  v.ql5Out.forEach((_, r) => {
    const id = cell(v.ql5Out, r, 0).toUpperCase();
    if (!/^(MIX|MTRX)\s+\d+$/.test(id)) return;
    mixByRow.set(r + 2, id);
    const n = parseInt(id.replace(/\D+/g, ''), 10);
    ql5Out.push({
      id,
      name: cell(v.ql5Out, r, 1),
      follow: dm7Ref(cell(f.ql5Out, r, 1)),
      color: asColor(cell(v.ql5Out, r, 2)),
      autoColor: autoColorOf(cell(f.ql5Out, r, 2)),
      position: cell(v.ql5Out, r, 4),
      pco: (id.startsWith('MIX') && n <= 9) || undefined,
    });
  });

  // ── RF_IEM: A RECEIVER, B CHANNEL, C USUAL, D DM7 CH, E NAME, F INITIALS, G IEM MIX ──
  const rx: RxChannel[] = [];
  v.rx.forEach((_, r) => {
    const receiver = parseInt(cell(v.rx, r, 0).replace(/\D+/g, ''), 10);
    const channel = parseInt(cell(v.rx, r, 1).replace(/\D+/g, ''), 10);
    if (!receiver || (channel !== 1 && channel !== 2)) return;
    const formula = cell(f.rx, r, 4);
    let follow: Link | undefined;
    const ch = dm7Ref(formula);
    if (ch != null) follow = { dm7: ch };
    const mix = /QL5_Mixes!\$?B\$?(\d+)/i.exec(formula);
    if (mix && mixByRow.has(+mix[1])) follow = { ql5Mix: mixByRow.get(+mix[1])! };
    rx.push({
      receiver,
      channel,
      usual: cell(v.rx, r, 2),
      dm7ch: cell(v.rx, r, 3),
      name: cell(v.rx, r, 4),
      follow,
      initials: cell(v.rx, r, 5),
      iemMix: cell(v.rx, r, 6),
    });
  });

  if (dm7In.length < 100 || ql5In.length < 60) {
    throw new Error(`Sheet layout not recognized (DM7 inputs: ${dm7In.length}, QL5 inputs: ${ql5In.length}). Nothing was changed.`);
  }

  const now = new Date().toISOString();
  return {
    version: 1,
    updatedAt: now,
    lastImport: now,
    lastPco: prev?.lastPco,
    lastPush: prev?.lastPush,
    settings: prev?.settings ?? DEFAULT_SETTINGS,
    dm7In, dm7Out, ql5In, ql5Out, rx,
  };
}
