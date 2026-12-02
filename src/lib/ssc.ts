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
import { readFile } from 'fs/promises';
import type { Server as IOServer } from 'socket.io';
import type { DataPool } from './pco';
import { DATA_POOL_PATH, withDataPoolLock, writeDataPoolFile } from './dataPoolFile';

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
  /** Internal (never emitted): epoch ms since rsqi first read 0, for offline debounce. */
  rsqiZeroSince: number | null;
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
/**
 * Meter coalescing. /m/rx{ch}/af and /rsqi are level meters — the receivers push
 * them many times a second, and every push used to become its own `ssc:update`
 * socket frame and therefore its own React render on every open display. With 8
 * receivers that was well over 100 renders/sec on the monitor walls, which is
 * what made the photo cross-fades stutter. Meter-only changes are now batched
 * and flushed at a fixed 10 Hz; state changes (mute, battery, link, name) still
 * go out the instant they arrive.
 */
const METER_FLUSH_MS           = 100;
/**
 * rsqi drops to 0 for a frame or two whenever RF momentarily fades, which used
 * to flip txConnected off/on and make the MUTED / LIVE / NO LINK badges flash.
 * Require rsqi to stay at 0 for this long before declaring the link down.
 */
const TX_OFFLINE_GRACE_MS      = 2_500;
/** Ignore AF meter jitter below this many percent — the aura can't show it anyway. */
const AF_MIN_DELTA             = 2;
/** Same idea for rsqi: ±1 % wobble is invisible on a ring/sparkline, so don't ship it. */
const RSQI_MIN_DELTA           = 2;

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
  /** `ip:ch` keys with meter-only changes waiting for the next 10 Hz flush. */
  private readonly meterDirty = new Set<string>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;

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
    this.startFlushLoop();
    for (const ip of receiverIPs) this.connectToReceiver(ip);
  }

  // ── Connection ──────────────────────────────────────────────────────────────

  private connectToReceiver(ip: string): void {
    const blank: ChannelState = {
      battery: null, mute: null, rxMute: null, txMute: null, muteConfig: null,
      signal: null, af: null, txConnected: true, txName: null,
      activeAntenna: null, batteryLifetime: null, frequency: null,
      rsqiZeroSince: null,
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
                recvState.channels[ch].txConnected   = false;
                recvState.channels[ch].rsqiZeroSince = null;
                this.queue(ip, ch, true);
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
      cs.mute   = computeMute(cs.rxMute, cs.txMute, cs.muteConfig);
      // Emit on any rxMute change, not just ones that move the *effective* mute:
      // the displays derive their MUTED / LIVE badge from the raw rxMute, so
      // suppressing this left them showing a stale badge whenever the effective
      // value happened to be pinned by the TX button.
      changed = true;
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

    if (changed) this.queue(ip, ch, true);
  }

  private processMeters(ip: string, ch: Channel, mRxObj: SSCObject): void {
    const cs = this.state.get(ip)!.channels[ch];
    let changed      = false;  // meter-only — safe to coalesce
    let stateChanged = false;  // link up/down — must go out this tick

    // /m/rx{ch}/rsqi — signal quality indicator 0-100 %.
    // rsqi=0 means no RF link (TX powered off or out of range) — it's the
    // primary TX-presence indicator, but a single zero reading is usually just
    // an RF dropout, so the loss is debounced over TX_OFFLINE_GRACE_MS (the
    // regain is instant: coming back should never be delayed).
    const rsqiRaw = mRxObj['rsqi'];
    if (typeof rsqiRaw === 'number') {
      // Always capture the edges (0 and the recovery off 0); damp the wobble between.
      if (cs.signal === null || rsqiRaw === 0 || cs.signal === 0 ||
          Math.abs(cs.signal - rsqiRaw) >= RSQI_MIN_DELTA) {
        cs.signal = rsqiRaw; changed = true;
      }
      if (rsqiRaw > 0) {
        cs.rsqiZeroSince = null;
        if (!cs.txConnected) { cs.txConnected = true; stateChanged = true; }
      } else if (cs.txConnected) {
        cs.rsqiZeroSince ??= Date.now();
        if (Date.now() - cs.rsqiZeroSince >= TX_OFFLINE_GRACE_MS) {
          cs.txConnected   = false;
          cs.rsqiZeroSince = null;
          stateChanged     = true;
        }
      }
    }

    // /m/rx{ch}/af — audio frequency level 0-100 %. Pure meter: sub-AF_MIN_DELTA
    // wobble is dropped so a steady voice doesn't emit on every packet.
    const afRaw = mRxObj['af'];
    if (typeof afRaw === 'number' && (cs.af === null || Math.abs(cs.af - afRaw) >= AF_MIN_DELTA || (afRaw === 0 && cs.af !== 0))) {
      cs.af = afRaw; changed = true;
    }

    // /m/rx{ch}/divi — active antenna: 0=none, 1=A, 2=B
    const diviRaw = mRxObj['divi'];
    if (typeof diviRaw === 'number') {
      const ant: 'A' | 'B' | null = diviRaw === 1 ? 'A' : diviRaw === 2 ? 'B' : null;
      if (cs.activeAntenna !== ant) { cs.activeAntenna = ant; changed = true; }
    }

    if (stateChanged)  this.queue(ip, ch, true);
    else if (changed)  this.queue(ip, ch, false);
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
      cs.mute   = computeMute(cs.rxMute, cs.txMute, cs.muteConfig);
      changed   = true; // same reasoning as rxMute above — raw state drives the badge
    }

    if (changed) this.queue(ip, ch, true);
  }

  // ── Emission ────────────────────────────────────────────────────────────────

  /**
   * Queue a channel for broadcast.
   *
   * `immediate` = a real state change (mute, link, battery, name, frequency):
   * goes out on this tick so the wall displays react without perceptible delay.
   * Otherwise it's meter churn (af / rsqi / antenna diversity) and is coalesced
   * into the next METER_FLUSH_MS flush — one frame per channel instead of one
   * per UDP packet.
   */
  private queue(ip: string, channel: Channel, immediate: boolean): void {
    const key = `${ip}:${channel}`;
    if (immediate) {
      this.meterDirty.delete(key);
      const cs = this.state.get(ip)?.channels[channel];
      if (cs) this.emit(ip, channel, cs);
      return;
    }
    this.meterDirty.add(key);
  }

  private startFlushLoop(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => this.flush(), METER_FLUSH_MS);
    // Don't hold the process open just for the meter pump.
    this.flushTimer.unref?.();
  }

  private flush(): void {
    // Promote debounced link losses first, so a channel that just went quiet
    // still gets its txConnected=false out even though no packet arrived.
    const now = Date.now();
    for (const recv of this.state.values()) {
      for (const ch of CHANNELS) {
        const cs = recv.channels[ch];
        if (cs.txConnected && cs.rsqiZeroSince !== null && now - cs.rsqiZeroSince >= TX_OFFLINE_GRACE_MS) {
          cs.txConnected   = false;
          cs.rsqiZeroSince = null;
          this.meterDirty.add(`${recv.ip}:${ch}`);
        }
      }
    }

    if (this.meterDirty.size === 0) return;
    for (const key of this.meterDirty) {
      const idx = key.lastIndexOf(':');
      const ip  = key.slice(0, idx);
      const ch  = (key.slice(idx + 1) === '1' ? 1 : 2) as Channel;
      const cs  = this.state.get(ip)?.channels[ch];
      if (cs) this.emit(ip, ch, cs);
    }
    this.meterDirty.clear();
  }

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
    await withDataPoolLock(async () => {
      const pool    = await this.readPool();
      const warning: LowBatteryWarning = { receiverIp: ip, channel, level, timestamp: new Date().toISOString() };
      const filtered = (pool.warnings ?? []).filter(w => !(w.receiverIp === ip && w.channel === channel));
      pool.warnings  = [...filtered, warning];
      await writeDataPoolFile(pool);
    });
  }

  private async persistHardwareName(rfKey: string, name: string): Promise<void> {
    await withDataPoolLock(async () => {
      const pool        = await this.readPool();
      pool.hardwareNames = { ...(pool.hardwareNames ?? {}), [rfKey]: name };
      await writeDataPoolFile(pool);
    });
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

    this.meterDirty.clear();
    this.ipChannelToRf = channelMap ?? buildIpChannelMap(receiverIPs);
    this.startFlushLoop();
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
    if (this.flushTimer) { clearInterval(this.flushTimer); this.flushTimer = null; }
    this.meterDirty.clear();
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
