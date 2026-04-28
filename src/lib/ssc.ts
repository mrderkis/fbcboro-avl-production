/**
 * Sennheiser Sound Control (SSC) bridge for EW-DX receivers.
 *
 * Protocol: JSON over UDP port 45.
 * Subscribe model: send {"osc":{"state":{"subscribe":{"to":"/","lifetime":30}}}}
 * then receive unsolicited updates for all property changes until lifetime expires.
 *
 * This module is server-only — it imports Node.js built-ins (dgram, fs).
 * Import it only from a custom server or Server Action / Route Handler running
 * in the Node.js runtime, never from a client component.
 */

import dgram from 'dgram';
import { readFile, writeFile } from 'fs/promises';
import path from 'path';
import type { Server as IOServer } from 'socket.io';
import type { DataPool } from './pco';

// ─── Types ────────────────────────────────────────────────────────────────────

interface ChannelState {
  battery: number | null;           // 0–100 %
  mute: boolean | null;
  signal: number | null;            // 0–100 % RSSI/quality
  txConnected: boolean;             // false when receiver returns error 424
  txName: string | null;            // name programmed into the transmitter
  activeAntenna: 'A' | 'B' | null; // diversity-selected RF path
}

export interface ReceiverState {
  ip: string;
  channels: Record<1 | 2, ChannelState>;
  lastSeen: number;        // unix ms
}

export interface ChannelUpdate {
  receiverIp: string;
  channel: 1 | 2;
  battery: number | null;
  mute: boolean | null;
  signal: number | null;
  txConnected: boolean;
  txName: string | null;
  activeAntenna: 'A' | 'B' | null;
}

export interface LowBatteryWarning {
  receiverIp: string;
  channel: 1 | 2;
  level: number;
  timestamp: string;
}

// Narrowed JSON value type — no `any` anywhere
type SSCPrimitive = string | number | boolean | null;
type SSCObject = { [key: string]: SSCValue };
type SSCValue = SSCPrimitive | SSCObject | SSCValue[];

// Extended data-pool shape — SSC appends these fields alongside PCO data
type PoolExtended = DataPool & {
  warnings?:      LowBatteryWarning[];
  hardwareNames?: Record<string, string>; // rfKey → last known transmitter name
};

// ─── Constants ────────────────────────────────────────────────────────────────

const SSC_PORT = 45;
const SUBSCRIPTION_LIFETIME_SECS = 30;
const RENEW_INTERVAL_MS = 25_000;      // re-subscribe before lifetime expires
const LOW_BATTERY_THRESHOLD = 20;      // warn at or below this %
const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

type Channel = 1 | 2;
const CHANNELS: readonly Channel[] = [1, 2];

// ─── IP → RF channel map (mirrors page.tsx logic, used for name persistence) ──
// First IP: ch1=RF1, ch2=RF2. Second IP: ch1=RF3, ch2=RF4. Etc.

function buildIpChannelMap(ips: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  ips.forEach((ip, idx) => {
    const rfBase = idx * 2 + 1;
    map[`${ip}:1`] = `RF${rfBase}`;
    map[`${ip}:2`] = `RF${rfBase + 1}`;
  });
  return map;
}

// ─── SSC Message Builders ─────────────────────────────────────────────────────

function buildSubscribeMsg(toPath: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      osc: {
        state: {
          subscribe: {
            to: toPath,
            lifetime: SUBSCRIPTION_LIFETIME_SECS,
          },
        },
      },
    })
  );
}

// Build a GET request for a specific leaf path.
// SSC GET: set the leaf value to null — receiver replies with the current value.
function buildGetMsg(channel: Channel, property: 'battery' | 'mute' | 'signal' | 'txName'): Buffer {
  const payloads: Record<typeof property, SSCObject> = {
    battery: { osc: { mics: { [channel]: { tx1: { battery: { lifetime: null } } } } } },
    mute:    { osc: { mics: { [channel]: { operation: { mute: null } } } } },
    signal:  { osc: { mics: { [channel]: { status: { signal: null } } } } },
    txName:  { osc: { mics: { [channel]: { tx1: { name: null } } } } },
  };
  return Buffer.from(JSON.stringify(payloads[property]));
}

// ─── SSC Value Extractor ──────────────────────────────────────────────────────

function dig(obj: SSCObject, keys: string[]): SSCValue {
  let cur: SSCValue = obj;
  for (const k of keys) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return null;
    cur = (cur as SSCObject)[k] ?? null;
  }
  return cur;
}

// ─── ReceiverManager ─────────────────────────────────────────────────────────

class ReceiverManager {
  private readonly sockets   = new Map<string, dgram.Socket>();
  private readonly state     = new Map<string, ReceiverState>();
  private readonly renewals  = new Map<string, ReturnType<typeof setInterval>>();
  private io: IOServer | null = null;
  private ipChannelToRf: Record<string, string> = {};

  /**
   * Start monitoring a set of EW-DX receivers.
   * Call once at server startup; pass the Socket.io server instance.
   */
  init(io: IOServer, receiverIPs: string[]): void {
    this.io = io;
    this.ipChannelToRf = buildIpChannelMap(receiverIPs);
    for (const ip of receiverIPs) {
      this.connectToReceiver(ip);
    }
  }

  // ── Connection ──────────────────────────────────────────────────────────────

  private connectToReceiver(ip: string): void {
    const blank: ChannelState = { battery: null, mute: null, signal: null, txConnected: true, txName: null, activeAntenna: null };
    this.state.set(ip, {
      ip,
      channels: { 1: { ...blank }, 2: { ...blank } },
      lastSeen: Date.now(),
    });

    const socket = dgram.createSocket('udp4');
    this.sockets.set(ip, socket);

    socket.on('error', (err) => {
      console.error(`[SSC] socket error for ${ip}:`, err.message);
    });

    socket.on('message', (msg: Buffer) => {
      this.handleMessage(ip, msg);
    });

    // Bind to an ephemeral local port, then subscribe and fetch initial state.
    socket.bind(undefined, undefined, () => {
      this.subscribe(socket, ip);
      for (const ch of CHANNELS) {
        this.get(socket, ip, ch, 'battery');
        this.get(socket, ip, ch, 'mute');
        this.get(socket, ip, ch, 'signal');
        this.get(socket, ip, ch, 'txName');
      }
    });

    // Renew subscription before the lifetime window closes.
    const timer = setInterval(() => {
      const s = this.sockets.get(ip);
      if (s) this.subscribe(s, ip);
    }, RENEW_INTERVAL_MS);

    this.renewals.set(ip, timer);
  }

  // ── Outbound helpers ────────────────────────────────────────────────────────

  private subscribe(socket: dgram.Socket, ip: string): void {
    const msg = buildSubscribeMsg('/');
    socket.send(msg, SSC_PORT, ip, (err) => {
      if (err) console.error(`[SSC] subscribe failed for ${ip}:`, err.message);
    });
  }

  private get(socket: dgram.Socket, ip: string, ch: Channel, prop: 'battery' | 'mute' | 'signal' | 'txName'): void {
    const msg = buildGetMsg(ch, prop);
    socket.send(msg, SSC_PORT, ip, (err) => {
      if (err) console.error(`[SSC] GET ${prop} ch${ch} failed for ${ip}:`, err.message);
    });
  }

  // ── Inbound handling ────────────────────────────────────────────────────────

  private handleMessage(ip: string, msg: Buffer): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(msg.toString('utf-8'));
    } catch {
      return; // Ignore non-JSON (broadcast noise, partial datagrams)
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;

    const root = parsed as SSCObject;
    const osc  = root['osc'];
    if (typeof osc !== 'object' || osc === null || Array.isArray(osc)) return;
    const oscObj = osc as SSCObject;

    // Top-level error response (e.g. error 424 — transmitter not connected)
    const errNode = oscObj['error'];
    if (typeof errNode === 'object' && errNode !== null && !Array.isArray(errNode)) {
      const errObj = errNode as SSCObject;
      const code   = errObj['code'];
      if (code === 424) {
        // Mark all channels as disconnected and emit
        const recvState = this.state.get(ip);
        if (recvState) {
          for (const ch of CHANNELS) {
            recvState.channels[ch].txConnected = false;
            this.emit(ip, ch, recvState.channels[ch]);
          }
        }
      }
      return;
    }

    this.processOsc(ip, oscObj);
  }

  private processOsc(ip: string, oscObj: SSCObject): void {
    const micsNode = oscObj['mics'];
    if (typeof micsNode !== 'object' || micsNode === null || Array.isArray(micsNode)) return;
    const mics = micsNode as SSCObject;

    const recvState = this.state.get(ip);
    if (!recvState) return;

    recvState.lastSeen = Date.now();

    for (const ch of CHANNELS) {
      const chNode = mics[String(ch)];
      if (typeof chNode !== 'object' || chNode === null || Array.isArray(chNode)) continue;
      const chObj = chNode as SSCObject;

      let changed = false;
      const cs    = recvState.channels[ch];

      // ── Battery (/mics/{ch}/tx1/battery/lifetime)
      const batteryRaw = dig(chObj, ['tx1', 'battery', 'lifetime']);
      if (typeof batteryRaw === 'number') {
        const prev      = cs.battery;
        cs.battery      = batteryRaw;
        cs.txConnected  = true;
        if (prev !== batteryRaw) {
          changed = true;
          if (batteryRaw <= LOW_BATTERY_THRESHOLD) {
            this.onLowBattery(ip, ch, batteryRaw);
          }
        }
      }

      // ── Mute (/mics/{ch}/operation/mute)
      const muteRaw = dig(chObj, ['operation', 'mute']);
      if (typeof muteRaw === 'boolean') {
        if (cs.mute !== muteRaw) { cs.mute = muteRaw; changed = true; }
      }

      // ── Signal (/mics/{ch}/status/signal)
      const signalRaw = dig(chObj, ['status', 'signal']);
      if (typeof signalRaw === 'number') {
        if (cs.signal !== signalRaw) { cs.signal = signalRaw; changed = true; }
      }

      // ── TX name (/mics/{ch}/tx1/name)
      const txNameRaw = dig(chObj, ['tx1', 'name']);
      if (typeof txNameRaw === 'string' && cs.txName !== txNameRaw) {
        cs.txName = txNameRaw;
        changed = true;
        const rfKey = this.ipChannelToRf[`${ip}:${ch}`];
        if (rfKey) {
          this.persistHardwareName(rfKey, txNameRaw).catch((e: unknown) => {
            console.error('[SSC] Failed to persist hardware name:', e);
          });
        }
      }

      // ── Active antenna (/mics/{ch}/status/active_antenna or rx_antenna)
      let antennaRaw: SSCValue = dig(chObj, ['status', 'active_antenna']);
      if (antennaRaw === null) antennaRaw = dig(chObj, ['status', 'rx_antenna']);
      if (antennaRaw === 'A' || antennaRaw === 'B') {
        if (cs.activeAntenna !== antennaRaw) { cs.activeAntenna = antennaRaw; changed = true; }
      }

      if (changed) this.emit(ip, ch, cs);
    }
  }

  // ── Emission ────────────────────────────────────────────────────────────────

  private emit(ip: string, channel: Channel, cs: ChannelState): void {
    if (!this.io) return;
    const update: ChannelUpdate = {
      receiverIp:    ip,
      channel,
      battery:       cs.battery,
      mute:          cs.mute,
      signal:        cs.signal,
      txConnected:   cs.txConnected,
      txName:        cs.txName,
      activeAntenna: cs.activeAntenna,
    };
    this.io.emit('ssc:update', update);
  }

  // ── Low-battery handling ────────────────────────────────────────────────────

  private onLowBattery(ip: string, channel: Channel, level: number): void {
    console.warn(`[SSC] Low battery: ${ip} ch${channel} = ${level}%`);

    if (this.io) {
      const warning: LowBatteryWarning = {
        receiverIp: ip,
        channel,
        level,
        timestamp: new Date().toISOString(),
      };
      this.io.emit('ssc:low-battery', warning);
    }

    this.persistWarning(ip, channel, level).catch((err: unknown) => {
      console.error('[SSC] Failed to persist low-battery warning:', err);
    });
  }

  private async readPool(): Promise<PoolExtended> {
    try {
      const raw = await readFile(DATA_POOL_PATH, 'utf-8');
      return JSON.parse(raw) as PoolExtended;
    } catch {
      return { planId: '', planTitle: '', planDate: '', lastSynced: '', vocalists: [], band: [] };
    }
  }

  /**
   * Append a low-battery entry to data-pool.json so the warning survives a
   * page reload. Existing PCO data is preserved; only `warnings` is touched.
   */
  private async persistWarning(ip: string, channel: Channel, level: number): Promise<void> {
    const pool = await this.readPool();

    const warning: LowBatteryWarning = { receiverIp: ip, channel, level, timestamp: new Date().toISOString() };
    const filtered = (pool.warnings ?? []).filter(
      (w) => !(w.receiverIp === ip && w.channel === channel)
    );
    pool.warnings = [...filtered, warning];

    await writeFile(DATA_POOL_PATH, JSON.stringify(pool, null, 2), 'utf-8');
  }

  /**
   * Write the transmitter's programmed name into data-pool.json under
   * `hardwareNames[rfKey]` so the mismatch check works on first page load
   * before any socket updates arrive.
   */
  private async persistHardwareName(rfKey: string, name: string): Promise<void> {
    const pool = await this.readPool();
    pool.hardwareNames = { ...(pool.hardwareNames ?? {}), [rfKey]: name };
    await writeFile(DATA_POOL_PATH, JSON.stringify(pool, null, 2), 'utf-8');
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  /**
   * Snapshot all current receiver states — useful for syncing a newly
   * connected Socket.io client to the current hardware state immediately.
   */
  getState(): ReceiverState[] {
    return Array.from(this.state.values());
  }

  /**
   * Per-receiver liveness summary for the Admin dashboard heartbeat.
   * "Alive" = heard from within the last 60 s (2× the 25 s renewal interval).
   */
  getHeartbeat(): { ip: string; lastSeen: number; isAlive: boolean }[] {
    const THRESHOLD = 60_000;
    return Array.from(this.state.values()).map(r => ({
      ip:       r.ip,
      lastSeen: r.lastSeen,
      isAlive:  Date.now() - r.lastSeen < THRESHOLD,
    }));
  }

  /**
   * Tear down all existing UDP connections and re-establish with a new IP list.
   * Called when the Admin UI saves updated receiver configuration.
   * The Socket.io server reference is preserved from the original init() call.
   */
  reinitialize(receiverIPs: string[]): void {
    for (const [, timer] of this.renewals) clearInterval(timer);
    this.renewals.clear();
    for (const [, socket] of this.sockets) {
      try { socket.close(); } catch { /* already closed */ }
    }
    this.sockets.clear();
    this.state.clear();

    this.ipChannelToRf = buildIpChannelMap(receiverIPs);
    for (const ip of receiverIPs) {
      this.connectToReceiver(ip);
    }
  }

  /**
   * Cleanly shut down all UDP sockets and cancel renewal timers.
   * Call when the server is shutting down.
   */
  destroy(): void {
    for (const [ip, timer] of this.renewals) {
      clearInterval(timer);
      this.renewals.delete(ip);
    }
    for (const [ip, socket] of this.sockets) {
      try { socket.close(); } catch { /* already closed */ }
      this.sockets.delete(ip);
    }
    this.state.clear();
    this.io = null;
  }
}

// ─── Singleton export ─────────────────────────────────────────────────────────

export const receiverManager = new ReceiverManager();
