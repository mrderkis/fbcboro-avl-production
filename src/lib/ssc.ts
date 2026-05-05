/**
 * Sennheiser Sound Control (SSC) bridge for EW-DX EM 2 receivers.
 *
 * Protocol: JSON over UDP port 45 (RFC path per official SSC spec, Mar 2023).
 *
 * Paths used:
 *   /rx1/name              — writable channel label (max 8 chars)
 *   /rx1/mute              — receiver output mute (read/write boolean)
 *   /rx2/name, /rx2/mute   — same for channel 2
 *   /m/rx1/rsqi            — signal quality 0-100 %
 *   /m/rx1/divi            — active antenna: 0=none, 1=A, 2=B
 *   /mates/tx1/battery/gauge — TX battery 0-100 % (read-only)
 *   /mates/tx1/name        — TX programmed name (read-only, informational)
 *   /mates/tx1/mute        — TX hardware mute button state (read-only)
 *
 * This module is server-only — it imports Node.js built-ins (dgram, fs).
 */

import dgram from 'dgram';
import { readFile, writeFile } from 'fs/promises';
import path from 'path';
import type { Server as IOServer } from 'socket.io';
import type { DataPool } from './pco';

// ─── Types ────────────────────────────────────────────────────────────────────

type MuteConfig = 'off' | 'rf_mute' | 'af_mute' | null;

interface ChannelState {
  battery: number | null;
  mute: boolean | null;        // effective: rxMute OR (txMute when muteConfig !== 'off')
  rxMute: boolean | null;      // /rx{ch}/mute  — receiver output mute (we control)
  txMute: boolean | null;      // /mates/tx{ch}/mute — TX hardware button state (read-only)
  muteConfig: MuteConfig;      // /mates/tx{ch}/mute_config — 'off'|'rf_mute'|'af_mute'
  signal: number | null;       // /m/rx{ch}/rsqi — 0-100 %
  af: number | null;           // /m/rx{ch}/af   — audio frequency level 0-100 %
  txConnected: boolean;
  txName: string | null;       // /rx{ch}/name — writable channel label (primary hw ID)
  activeAntenna: 'A' | 'B' | null;
  batteryLifetime: number | null; // /mates/tx{ch}/battery/lifetime — minutes remaining
  frequency: number | null;       // /rx{ch}/frequency — operating frequency in Hz
}

export interface ReceiverState {
  ip: string;
  channels: Record<1 | 2, ChannelState>;
  lastSeen: number;
}

export interface ChannelUpdate {
  receiverIp: string;
  channel: 1 | 2;
  battery: number | null;
  mute: boolean | null;       // computed effective mute (for toggle-button logic)
  rxMute: boolean | null;     // receiver output mute state (raw)
  txMute: boolean | null;     // TX hardware button state (raw)
  muteConfig: MuteConfig;
  signal: number | null;
  af: number | null;
  txConnected: boolean;
  txName: string | null;
  activeAntenna: 'A' | 'B' | null;
  batteryLifetime: number | null;
  frequency: number | null;
}

export interface LowBatteryWarning {
  receiverIp: string;
  channel: 1 | 2;
  level: number;
  timestamp: string;
}

type SSCPrimitive = string | number | boolean | null;
type SSCObject    = { [key: string]: SSCValue };
type SSCValue     = SSCPrimitive | SSCObject | SSCValue[];

type PoolExtended = DataPool & {
  warnings?:      LowBatteryWarning[];
  hardwareNames?: Record<string, string>;
};

// ─── Constants ────────────────────────────────────────────────────────────────

const SSC_PORT                 = 45;
const SUBSCRIPTION_LIFETIME_SECS = 30;
const RENEW_INTERVAL_MS        = 25_000;
const LOW_BATTERY_THRESHOLD    = 20;
const RX_NAME_MAX_LEN          = 8;    // /rx{ch}/name hard limit per spec
const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

type Channel = 1 | 2;
const CHANNELS: readonly Channel[] = [1, 2];

// ─── IP → RF channel map ──────────────────────────────────────────────────────

function buildIpChannelMap(ips: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  ips.forEach((ip, idx) => {
    const rfBase = idx * 2 + 1;
    map[`${ip}:1`] = `RF${rfBase}`;
    map[`${ip}:2`] = `RF${rfBase + 1}`;
  });
  return map;
}

// ─── Effective mute ───────────────────────────────────────────────────────────

// When mute_config is "off" the TX button is physically disabled on the receiver —
// pressing it has no effect on audio. Only the receiver software mute (rxMute) counts.
function computeMute(rx: boolean | null, tx: boolean | null, config: MuteConfig): boolean | null {
  const txActive = config === 'off' ? null : tx;
  if (rx === null && txActive === null) return null;
  return (rx === true) || (txActive === true);
}

// SSC spec says boolean, but some EW-DX firmware revisions emit 0/1 as numbers.
function parseMuteBool(raw: SSCValue): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (raw === 1) return true;
  if (raw === 0) return false;
  return null;
}

// ─── SSC Message Builders ─────────────────────────────────────────────────────

/**
 * Subscription request covering all EW-DX paths we monitor.
 * Uses the official array format with '#' parameter object.
 * The receiver sends current values for all paths immediately on subscribe.
 */
function buildSubscribeMsg(): Buffer {
  return Buffer.from(JSON.stringify({
    osc: {
      state: {
        subscribe: [
          {
            '#': {
              min:      0,
              max:      0,
              count:    1000,
              lifetime: SUBSCRIPTION_LIFETIME_SECS,
            },
            rx1: { name: null, mute: null, sync_settings: { mute_config: null }, frequency: null },
            rx2: { name: null, mute: null, sync_settings: { mute_config: null }, frequency: null },
            m: {
              rx1: { rsqi: null, divi: null, af: null },
              rx2: { rsqi: null, divi: null, af: null },
            },
            mates: {
              tx1: { battery: { gauge: null, lifetime: null }, name: null, mute: null },
              tx2: { battery: { gauge: null, lifetime: null }, name: null, mute: null },
            },
          },
        ],
      },
    },
  }));
}

// ─── ReceiverManager ─────────────────────────────────────────────────────────

class ReceiverManager {
  private readonly sockets      = new Map<string, dgram.Socket>();
  private readonly state        = new Map<string, ReceiverState>();
  private readonly renewals     = new Map<string, ReturnType<typeof setInterval>>();
  private readonly lastErrLogMs = new Map<string, number>();
  private io: IOServer | null = null;
  private ipChannelToRf: Record<string, string> = {};

  // Suppress repeated errors for the same IP — on Windows, UDP sockets surface
  // ICMP "unreachable" errors for every send when a receiver is off-network.
  private rateLogError(ip: string, msg: string): void {
    const now  = Date.now();
    const last = this.lastErrLogMs.get(ip) ?? 0;
    if (now - last > 30_000) {
      console.error(`[SSC] ${msg}`);
      this.lastErrLogMs.set(ip, now);
    }
  }

  init(io: IOServer, receiverIPs: string[], channelMap?: Record<string, string>): void {
    this.io = io;
    this.ipChannelToRf = channelMap ?? buildIpChannelMap(receiverIPs);
    for (const ip of receiverIPs) this.connectToReceiver(ip);
  }

  // ── Connection ──────────────────────────────────────────────────────────────

  private connectToReceiver(ip: string): void {
    const blank: ChannelState = {
      battery: null, mute: null, rxMute: null, txMute: null, muteConfig: null,
      signal: null, af: null, txConnected: true, txName: null,
      activeAntenna: null, batteryLifetime: null, frequency: null,
    };
    this.state.set(ip, {
      ip,
      channels: { 1: { ...blank }, 2: { ...blank } },
      lastSeen: Date.now(),
    });

    const socket = dgram.createSocket('udp4');
    this.sockets.set(ip, socket);

    socket.on('error', (err) => {
      this.rateLogError(ip, `socket error for ${ip}: ${err.message}`);
    });

    socket.on('message', (msg: Buffer) => {
      this.handleMessage(ip, msg);
    });

    // Bind then subscribe. The subscription initial notification delivers
    // current values for all subscribed paths — no separate GET needed.
    socket.bind(undefined, undefined, () => {
      this.sendSubscription(socket, ip);
    });

    // Renew before the 30 s lifetime expires; renewal also refreshes values.
    const timer = setInterval(() => {
      const s = this.sockets.get(ip);
      if (s) this.sendSubscription(s, ip);
    }, RENEW_INTERVAL_MS);

    this.renewals.set(ip, timer);
  }

  private sendSubscription(socket: dgram.Socket, ip: string): void {
    const msg = buildSubscribeMsg();
    socket.send(msg, SSC_PORT, ip, (err) => {
      if (err) this.rateLogError(ip, `subscribe failed for ${ip}: ${err.message}`);
    });
  }

  // ── Inbound handling ────────────────────────────────────────────────────────

  private handleMessage(ip: string, msg: Buffer): void {
    let parsed: unknown;
    try { parsed = JSON.parse(msg.toString('utf-8')); }
    catch { return; }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    const root = parsed as SSCObject;

    // SSC system messages (errors, subscription acks) have 'osc' as root key
    if ('osc' in root) {
      const oscNode = root['osc'];
      if (typeof oscNode === 'object' && oscNode !== null && !Array.isArray(oscNode)) {
        const errNode = (oscNode as SSCObject)['error'];
        if (typeof errNode === 'object' && errNode !== null && !Array.isArray(errNode)) {
          // Error 424 = failed dependency (TX not paired/present)
          const code = (errNode as SSCObject)['code'];
          if (code === 424) {
            const recvState = this.state.get(ip);
            if (recvState) {
              for (const ch of CHANNELS) {
                recvState.channels[ch].txConnected = false;
                this.emit(ip, ch, recvState.channels[ch]);
              }
            }
          }
        }
      }
      return;
    }

    // Data notifications: root keys are the SSC address prefixes
    this.processDataMessage(ip, root);
  }

  private processDataMessage(ip: string, root: SSCObject): void {
    const recvState = this.state.get(ip);
    if (!recvState) return;
    recvState.lastSeen = Date.now();

    // /rx1 and /rx2 — channel name, mute
    for (const ch of CHANNELS) {
      const rxNode = root[`rx${ch}`];
      if (rxNode && typeof rxNode === 'object' && !Array.isArray(rxNode)) {
        this.processRxData(ip, ch, rxNode as SSCObject);
      }
    }

    // /m/rx1 and /m/rx2 — signal quality, active antenna
    const mNode = root['m'];
    if (mNode && typeof mNode === 'object' && !Array.isArray(mNode)) {
      const mObj = mNode as SSCObject;
      for (const ch of CHANNELS) {
        const mRxNode = mObj[`rx${ch}`];
        if (mRxNode && typeof mRxNode === 'object' && !Array.isArray(mRxNode)) {
          this.processMeters(ip, ch, mRxNode as SSCObject);
        }
      }
    }

    // /mates/tx1 and /mates/tx2 — battery, TX name, TX mute button
    const matesNode = root['mates'];
    if (matesNode && typeof matesNode === 'object' && !Array.isArray(matesNode)) {
      const matesObj = matesNode as SSCObject;
      for (const ch of CHANNELS) {
        const txNode = matesObj[`tx${ch}`];
        if (txNode && typeof txNode === 'object' && !Array.isArray(txNode)) {
          this.processMateData(ip, ch, txNode as SSCObject);
        }
      }
    }
  }

  private processRxData(ip: string, ch: Channel, rxObj: SSCObject): void {
    const cs = this.state.get(ip)!.channels[ch];
    let changed = false;

    // /rx{ch}/name — writable channel label; this is the primary hardware name
    const nameRaw = rxObj['name'];
    if (typeof nameRaw === 'string' && cs.txName !== nameRaw) {
      cs.txName = nameRaw;
      changed = true;
      const rfKey = this.ipChannelToRf[`${ip}:${ch}`];
      if (rfKey) {
        this.persistHardwareName(rfKey, nameRaw).catch((e: unknown) => {
          console.error('[SSC] Failed to persist hardware name:', e);
        });
      }
    }

    // /rx{ch}/mute — receiver output mute (we control this via setMute)
    const muteRaw = parseMuteBool(rxObj['mute']);
    if (muteRaw !== null && cs.rxMute !== muteRaw) {
      cs.rxMute = muteRaw;
      const effective = computeMute(cs.rxMute, cs.txMute, cs.muteConfig);
      if (cs.mute !== effective) { cs.mute = effective; changed = true; }
    }

    // /rx{ch}/sync_settings/mute_config — receiver-side mutelock setting.
    // Use this path (not /mates/tx{ch}/mute_config) because it is always
    // available regardless of TX power state and is what Companion reads.
    const syncNode = rxObj['sync_settings'];
    if (syncNode && typeof syncNode === 'object' && !Array.isArray(syncNode)) {
      const cfgRaw = (syncNode as SSCObject)['mute_config'];
      if (typeof cfgRaw === 'string') {
        const cfg: MuteConfig =
          cfgRaw === 'off' || cfgRaw === 'rf_mute' || cfgRaw === 'af_mute' ? cfgRaw : null;
        if (cs.muteConfig !== cfg) {
          cs.muteConfig = cfg;
          const effective = computeMute(cs.rxMute, cs.txMute, cs.muteConfig);
          if (cs.mute !== effective) { cs.mute = effective; }
          changed = true;
        }
      }
    }

    // /rx{ch}/frequency — operating frequency in Hz
    const freqRaw = rxObj['frequency'];
    if (typeof freqRaw === 'number' && cs.frequency !== freqRaw) {
      cs.frequency = freqRaw; changed = true;
    }

    if (changed) this.emit(ip, ch, cs);
  }

  private processMeters(ip: string, ch: Channel, mRxObj: SSCObject): void {
    const cs = this.state.get(ip)!.channels[ch];
    let changed = false;

    // /m/rx{ch}/rsqi — signal quality indicator 0-100 %.
    // rsqi=0 means no RF link (TX powered off or out of range) — use it as
    // the primary TX-presence indicator since it updates immediately.
    const rsqiRaw = mRxObj['rsqi'];
    if (typeof rsqiRaw === 'number') {
      if (cs.signal !== rsqiRaw) { cs.signal = rsqiRaw; changed = true; }
      const nowConnected = rsqiRaw > 0;
      if (cs.txConnected !== nowConnected) { cs.txConnected = nowConnected; changed = true; }
    }

    // /m/rx{ch}/af — audio frequency level 0-100 %
    const afRaw = mRxObj['af'];
    if (typeof afRaw === 'number' && cs.af !== afRaw) {
      cs.af = afRaw; changed = true;
    }

    // /m/rx{ch}/divi — active antenna: 0=none, 1=A, 2=B
    const diviRaw = mRxObj['divi'];
    if (typeof diviRaw === 'number') {
      const ant: 'A' | 'B' | null = diviRaw === 1 ? 'A' : diviRaw === 2 ? 'B' : null;
      if (cs.activeAntenna !== ant) { cs.activeAntenna = ant; changed = true; }
    }

    if (changed) this.emit(ip, ch, cs);
  }

  private processMateData(ip: string, ch: Channel, txObj: SSCObject): void {
    const cs = this.state.get(ip)!.channels[ch];
    let changed = false;

    // /mates/tx{ch}/battery/gauge + /lifetime — TX charge 0-100 % and minutes remaining
    // gauge===null means TX is not present (424 path; some firmware sends null instead).
    const battNode = txObj['battery'];
    if (battNode && typeof battNode === 'object' && !Array.isArray(battNode)) {
      const gauge = (battNode as SSCObject)['gauge'];
      if (gauge === null) {
        if (cs.txConnected) { cs.txConnected = false; changed = true; }
      } else if (typeof gauge === 'number') {
        const prev = cs.battery;
        cs.battery = gauge;
        if (prev !== gauge) {
          changed = true;
          if (gauge <= LOW_BATTERY_THRESHOLD) this.onLowBattery(ip, ch, gauge);
        }
      }
      const lifetime = (battNode as SSCObject)['lifetime'];
      if (typeof lifetime === 'number' && cs.batteryLifetime !== lifetime) {
        cs.batteryLifetime = lifetime; changed = true;
      }
    }

    // /mates/tx{ch}/mute — TX hardware mute button (read-only)
    const txMuteRaw = parseMuteBool(txObj['mute']);
    if (txMuteRaw !== null && cs.txMute !== txMuteRaw) {
      cs.txMute = txMuteRaw;
      const effective = computeMute(cs.rxMute, cs.txMute, cs.muteConfig);
      if (cs.mute !== effective) { cs.mute = effective; changed = true; }
    }

    if (changed) this.emit(ip, ch, cs);
  }

  // ── Emission ────────────────────────────────────────────────────────────────

  private emit(ip: string, channel: Channel, cs: ChannelState): void {
    if (!this.io) return;
    const update: ChannelUpdate = {
      receiverIp:      ip,
      channel,
      battery:         cs.battery,
      mute:            cs.mute,
      rxMute:          cs.rxMute,
      txMute:          cs.txMute,
      muteConfig:      cs.muteConfig,
      signal:          cs.signal,
      af:              cs.af,
      txConnected:     cs.txConnected,
      txName:          cs.txName,
      activeAntenna:   cs.activeAntenna,
      batteryLifetime: cs.batteryLifetime,
      frequency:       cs.frequency,
    };
    this.io.emit('ssc:update', update);
  }

  // ── Low-battery handling ────────────────────────────────────────────────────

  private onLowBattery(ip: string, channel: Channel, level: number): void {
    console.warn(`[SSC] Low battery: ${ip} ch${channel} = ${level}%`);
    if (this.io) {
      const warning: LowBatteryWarning = { receiverIp: ip, channel, level, timestamp: new Date().toISOString() };
      this.io.emit('ssc:low-battery', warning);
    }
    this.persistWarning(ip, channel, level).catch((err: unknown) => {
      console.error('[SSC] Failed to persist low-battery warning:', err);
    });
  }

  // ── Pool persistence ────────────────────────────────────────────────────────

  private async readPool(): Promise<PoolExtended> {
    try {
      const raw = await readFile(DATA_POOL_PATH, 'utf-8');
      return JSON.parse(raw) as PoolExtended;
    } catch {
      return { planId: '', planTitle: '', planDate: '', lastSynced: '', vocalists: [], band: [], songAssignments: [] };
    }
  }

  private async persistWarning(ip: string, channel: Channel, level: number): Promise<void> {
    const pool    = await this.readPool();
    const warning: LowBatteryWarning = { receiverIp: ip, channel, level, timestamp: new Date().toISOString() };
    const filtered = (pool.warnings ?? []).filter(w => !(w.receiverIp === ip && w.channel === channel));
    pool.warnings  = [...filtered, warning];
    await writeFile(DATA_POOL_PATH, JSON.stringify(pool, null, 2), 'utf-8');
  }

  private async persistHardwareName(rfKey: string, name: string): Promise<void> {
    const pool        = await this.readPool();
    pool.hardwareNames = { ...(pool.hardwareNames ?? {}), [rfKey]: name };
    await writeFile(DATA_POOL_PATH, JSON.stringify(pool, null, 2), 'utf-8');
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  getState(): ReceiverState[] {
    return Array.from(this.state.values());
  }

  getHeartbeat(): { ip: string; lastSeen: number; isAlive: boolean }[] {
    const THRESHOLD = 60_000;
    return Array.from(this.state.values()).map(r => ({
      ip:       r.ip,
      lastSeen: r.lastSeen,
      isAlive:  Date.now() - r.lastSeen < THRESHOLD,
    }));
  }

  reinitialize(receiverIPs: string[], channelMap?: Record<string, string>): void {
    for (const [, timer]  of this.renewals) clearInterval(timer);
    this.renewals.clear();
    for (const [, socket] of this.sockets) {
      try { socket.close(); } catch { /* already closed */ }
    }
    this.sockets.clear();
    this.state.clear();
    this.lastErrLogMs.clear();

    this.ipChannelToRf = channelMap ?? buildIpChannelMap(receiverIPs);
    for (const ip of receiverIPs) this.connectToReceiver(ip);
  }

  // ── SET Commands ─────────────────────────────────────────────────────────────

  /**
   * Mute/unmute a channel's receiver output.
   * Writes to /rx{ch}/mute (the only writable mute path on EW-DX EM 2).
   */
  public setMute(ip: string, ch: Channel, muted: boolean): void {
    this.sendMsg(ip, Buffer.from(JSON.stringify({ [`rx${ch}`]: { mute: muted } })));
  }

  /**
   * Write a name to /rx{ch}/name — the writable channel label shown on the
   * receiver display (max 8 chars per spec). Truncates silently.
   *
   * Note: /mates/tx{ch}/name is read-only and cannot be written from here.
   */
  public renameTx(ip: string, ch: Channel, name: string): void {
    const truncated = name.slice(0, RX_NAME_MAX_LEN);
    this.sendMsg(ip, Buffer.from(JSON.stringify({ [`rx${ch}`]: { name: truncated } })));
  }

  private sendMsg(ip: string, msg: Buffer): void {
    const socket = this.sockets.get(ip);
    if (!socket) {
      console.warn(`[SSC] no open socket for ${ip} — receiver not configured?`);
      return;
    }
    socket.send(msg, SSC_PORT, ip, (err) => {
      if (err) this.rateLogError(ip, `send failed for ${ip}: ${err.message}`);
    });
  }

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
