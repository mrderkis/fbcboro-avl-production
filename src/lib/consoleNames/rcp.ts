/**
 * Minimal Yamaha RCP client (TCP 49280) — the protocol Companion's Yamaha
 * module speaks. Text lines:
 *   → get MIXER:Current/InCh/Label/Name 48 0
 *   ← OK get MIXER:Current/InCh/Label/Name 48 0 "JEFF"
 *   → set MIXER:Current/InCh/Label/Name 48 0 "JEFF"
 *   ← OK set MIXER:Current/InCh/Label/Name 48 0 "JEFF"
 *   ← ERROR get InvalidArgument
 * The console also sends unsolicited NOTIFY lines when anything changes; those
 * are ignored. Replies come back in order, so commands are matched FIFO, with
 * a small window in flight so a full read of 360 labels takes about a second
 * without flooding the console.
 */

import net from 'net';

export interface RcpReply { ok: boolean; line: string; value?: string }

interface Pending { resolve: (r: RcpReply) => void; reject: (e: Error) => void }

export const RCP_PORT = 49280;

export class RcpConnection {
  private buf = '';
  private queue: Pending[] = [];
  private closed = false;

  private constructor(private sock: net.Socket, readonly ip: string) {
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => this.onData(d));
    const fail = (e: Error) => this.failAll(e);
    sock.on('error', fail);
    sock.on('close', () => fail(new Error(`${ip}: connection closed`)));
  }

  static open(ip: string, timeoutMs = 3000): Promise<RcpConnection> {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: ip, port: RCP_PORT });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`${ip}: no answer on port ${RCP_PORT}`));
      }, timeoutMs);
      sock.once('connect', () => {
        clearTimeout(timer);
        resolve(new RcpConnection(sock, ip));
      });
      sock.once('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`${ip}: ${e.message}`));
      });
    });
  }

  private onData(d: string): void {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      const ok = line.startsWith('OK ');
      if (!ok && !line.startsWith('ERROR')) continue; // NOTIFY, OKm, blank
      const p = this.queue.shift();
      if (!p) continue;
      const m = /"((?:[^"\\]|\\.)*)"\s*$/.exec(line);
      p.resolve({ ok, line, value: m ? m[1] : undefined });
    }
  }

  private failAll(e: Error): void {
    this.closed = true;
    for (const p of this.queue.splice(0)) p.reject(e);
  }

  send(cmd: string, timeoutMs = 3000): Promise<RcpReply> {
    if (this.closed) return Promise.reject(new Error(`${this.ip}: connection closed`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // A lost reply would shift every later reply onto the wrong command.
        this.sock.destroy();
        this.failAll(new Error(`${this.ip}: no reply to "${cmd}"`));
      }, timeoutMs);
      this.queue.push({
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.sock.write(cmd + '\n');
    });
  }

  /** Send many commands, keeping at most `window` in flight. Replies are in input order. */
  async sendAll(cmds: string[], window = 12): Promise<RcpReply[]> {
    const out: RcpReply[] = new Array(cmds.length);
    let next = 0;
    const worker = async () => {
      while (next < cmds.length) {
        const i = next++;
        out[i] = await this.send(cmds[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(window, cmds.length) }, worker));
    return out;
  }

  close(): void {
    this.closed = true;
    this.sock.end();
    setTimeout(() => this.sock.destroy(), 200);
  }
}

/** A quoted RCP string argument. consoleText() has already removed quotes. */
export const rcpString = (s: string): string => `"${s}"`;
