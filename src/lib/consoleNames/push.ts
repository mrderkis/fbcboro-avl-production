/**
 * Push console names to the hardware — what Companion did from the sheet.
 *
 *   FOH  DM7  192.168.120.10   inputs 1–120, MIX 1–48, MTRX 1–12   (RCP)
 *   AFV  DM7  192.168.120.11   same, with the AFV names/colors      (RCP)
 *   MON  QL5  192.168.111.10   inputs 1–64, ST IN 1–8, MIX 1–16, MTRX 1–8
 *   RX   EW-DX receivers 1–8 (RECEIVER_IPS order), channel names    (SSC)
 *
 * Every push reads the device first and only sends what differs, so a push
 * with nothing to change touches nothing, and the same code produces the
 * preview. Addresses can be overridden with CONSOLE_FOH_IP / CONSOLE_AFV_IP /
 * CONSOLE_MON_IP.
 */

import dgram from 'dgram';
import { readSettings } from '../settings';
import { consoleText, resolve, type Color, type NameTables } from './model';
import { RcpConnection, rcpString } from './rcp';

export type TargetId = 'foh' | 'afv' | 'mon' | 'rx';
export const ALL_TARGETS: TargetId[] = ['foh', 'afv', 'mon', 'rx'];

export const TARGET_LABEL: Record<TargetId, string> = {
  foh: 'DM7 FOH',
  afv: 'DM7 AFV (Broadcast)',
  mon: 'QL5 Monitors',
  rx: 'RF Receivers',
};

function consoleIp(t: Exclude<TargetId, 'rx'>): string {
  if (t === 'foh') return process.env.CONSOLE_FOH_IP || '192.168.120.10';
  if (t === 'afv') return process.env.CONSOLE_AFV_IP || '192.168.120.11';
  return process.env.CONSOLE_MON_IP || '192.168.111.10';
}

export interface Change { label: string; from: string; to: string }

export interface TargetReport {
  target: TargetId;
  label: string;
  address: string;
  reachable: boolean;
  error?: string;
  checked: number;
  changes: Change[];
  /** Set after a real push. */
  sent?: number;
  failed?: string[];
}

// ─── Console colors ───────────────────────────────────────────────────────────
// The sheet says Cyan/Magenta; the DM7 calls those SkyBlue/Pink. The QL5 uses
// the sheet's spelling.

const dm7Color = (c: Color): string => (c === 'Cyan' ? 'SkyBlue' : c === 'Magenta' ? 'Pink' : c);

// ─── Desired parameters per console ───────────────────────────────────────────

interface Param { label: string; path: string; x: number; want: string }

function labelParams(label: string, path: string, x: number, name: string, color: string): Param[] {
  return [
    { label: `${label} name`, path: `MIXER:Current/${path}/Label/Name`, x, want: consoleText(name) },
    { label: `${label} color`, path: `MIXER:Current/${path}/Label/Color`, x, want: color },
  ];
}

function outPath(id: string): { path: string; x: number } {
  const [kind, n] = id.split(/\s+/);
  return { path: kind === 'MTRX' ? 'Mtrx' : 'Mix', x: parseInt(n, 10) - 1 };
}

function desiredParams(doc: NameTables, t: Exclude<TargetId, 'rx'>): Param[] {
  const r = resolve(doc);
  const out: Param[] = [];
  if (t === 'foh' || t === 'afv') {
    for (const ch of r.dm7In) {
      out.push(...labelParams(`CH ${ch.ch}`, 'InCh', ch.ch - 1, t === 'foh' ? ch.foh : ch.afv, dm7Color(ch.color)));
    }
    for (const o of r.dm7Out) {
      const { path, x } = outPath(o.id);
      out.push(...labelParams(o.id, path, x,
        t === 'foh' ? o.foh : o.afv,
        dm7Color(t === 'foh' ? o.fohColor : o.afvColor)));
    }
  } else {
    for (const i of r.ql5In) {
      const st = /^ST IN (\d)$/.exec(i.id);
      if (st) {
        // RCP addresses each stereo input as two mono halves: ST IN n = 2n-2 (L), 2n-1 (R).
        const n = parseInt(st[1], 10);
        out.push(...labelParams(`${i.id} L`, 'StInCh', 2 * n - 2, i.name, i.color));
        out.push(...labelParams(`${i.id} R`, 'StInCh', 2 * n - 1, i.name, i.color));
      } else {
        out.push(...labelParams(`CH ${i.id}`, 'InCh', parseInt(i.id, 10) - 1, i.name, i.color));
      }
    }
    for (const o of r.ql5Out) {
      const { path, x } = outPath(o.id);
      out.push(...labelParams(o.id, path, x, o.name, o.color));
    }
  }
  return out;
}

async function runConsole(doc: NameTables, t: Exclude<TargetId, 'rx'>, write: boolean): Promise<TargetReport> {
  const address = consoleIp(t);
  const report: TargetReport = { target: t, label: TARGET_LABEL[t], address, reachable: false, checked: 0, changes: [] };
  let conn: RcpConnection | null = null;
  try {
    conn = await RcpConnection.open(address);
    report.reachable = true;
    const params = desiredParams(doc, t);
    const current = await conn.sendAll(params.map((p) => `get ${p.path} ${p.x} 0`));
    const todo: Param[] = [];
    params.forEach((p, i) => {
      const cur = current[i];
      if (!cur.ok) return; // parameter this console doesn't have — skip it
      report.checked++;
      if ((cur.value ?? '') !== p.want) {
        todo.push(p);
        report.changes.push({ label: p.label, from: cur.value ?? '', to: p.want });
      }
    });
    if (write && todo.length) {
      const replies = await conn.sendAll(todo.map((p) => `set ${p.path} ${p.x} 0 ${rcpString(p.want)}`), 4);
      report.sent = replies.filter((r) => r.ok).length;
      report.failed = todo.flatMap((p, i) => (replies[i].ok ? [] : [`${p.label}: ${replies[i].line}`]));
    } else if (write) {
      report.sent = 0;
      report.failed = [];
    }
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
  } finally {
    conn?.close();
  }
  return report;
}

// ─── Receivers (Sennheiser SSC over UDP 45) ───────────────────────────────────

const SSC_PORT = 45;

/** One SSC request/reply on a throwaway socket (the monitor's sockets live in the other module copy). */
function sscRequest(ip: string, body: object, timeoutMs = 1500): Promise<Record<string, { name?: string }>> {
  return new Promise((resolveP, reject) => {
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => { sock.close(); reject(new Error(`${ip}: no SSC reply`)); }, timeoutMs);
    sock.on('message', (msg) => {
      clearTimeout(timer);
      sock.close();
      try { resolveP(JSON.parse(msg.toString())); } catch { reject(new Error(`${ip}: bad SSC reply`)); }
    });
    sock.on('error', (e) => { clearTimeout(timer); sock.close(); reject(e); });
    sock.send(JSON.stringify(body), SSC_PORT, ip);
  });
}

async function receiverIps(): Promise<string[]> {
  const env = process.env.RECEIVER_IPS;
  const list = env ?? (await readSettings()).receivers.map((r) => r.ip).join(',');
  return list.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Receiver channel names are uppercase on the EW-DX display. */
const rxText = (s: string): string => consoleText(s).toUpperCase();

async function runReceivers(doc: NameTables, write: boolean): Promise<TargetReport> {
  const ips = await receiverIps();
  const report: TargetReport = {
    target: 'rx', label: TARGET_LABEL.rx, address: `${ips.length} receivers`,
    reachable: false, checked: 0, changes: [],
  };
  if (write) { report.sent = 0; report.failed = []; }
  const errors: string[] = [];
  const wanted = resolve(doc).rx;

  await Promise.all(ips.map(async (ip, idx) => {
    const receiver = idx + 1;
    const rows = wanted.filter((r) => r.receiver === receiver);
    if (!rows.length) return;
    try {
      const cur = await sscRequest(ip, Object.fromEntries(rows.map((r) => [`rx${r.channel}`, { name: null }])));
      report.reachable = true;
      const set: Record<string, { name: string }> = {};
      for (const r of rows) {
        report.checked++;
        const want = rxText(r.name);
        const have = cur[`rx${r.channel}`]?.name ?? '';
        if (have !== want) {
          set[`rx${r.channel}`] = { name: want };
          report.changes.push({ label: `RX ${receiver} ch ${r.channel} (${r.usual})`, from: have, to: want });
        }
      }
      if (write && Object.keys(set).length) {
        try {
          await sscRequest(ip, set);
          report.sent! += Object.keys(set).length;
        } catch (e) {
          report.failed!.push(`RX ${receiver}: ${e instanceof Error ? e.message : e}`);
        }
      }
    } catch (e) {
      errors.push(`RX ${receiver}: ${e instanceof Error ? e.message : e}`);
    }
  }));

  report.changes.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  if (errors.length) report.error = errors.sort().join('; ');
  return report;
}

// ─── Entry point ──────────────────────────────────────────────────────────────

declare global {
  var __CONSOLE_PUSH_BUSY__: boolean | undefined;
}

/**
 * Compare (write=false) or push (write=true) the given targets. Targets run in
 * parallel; each one is independent, so an unreachable console doesn't stop
 * the others.
 */
export async function pushConsoleNames(
  doc: NameTables,
  targets: TargetId[],
  write: boolean,
): Promise<TargetReport[]> {
  if (write) {
    if (globalThis.__CONSOLE_PUSH_BUSY__) throw new Error('A push is already running.');
    globalThis.__CONSOLE_PUSH_BUSY__ = true;
  }
  try {
    return await Promise.all(targets.map((t) => (t === 'rx' ? runReceivers(doc, write) : runConsole(doc, t, write))));
  } finally {
    if (write) globalThis.__CONSOLE_PUSH_BUSY__ = false;
  }
}

export function describePush(reports: TargetReport[], write: boolean): string {
  return reports.map((r) => {
    if (!r.reachable) return `${r.label}: unreachable${r.error ? ` (${r.error})` : ''}`;
    const fails = r.failed?.length ? `, ${r.failed.length} failed` : '';
    const partial = r.error ? ` [${r.error}]` : '';
    return write
      ? `${r.label}: ${r.sent ?? 0} changed${fails}${partial}`
      : `${r.label}: ${r.changes.length} to change${partial}`;
  }).join(' · ');
}
