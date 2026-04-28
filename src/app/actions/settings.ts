'use server';

import dgram from 'dgram';
import { revalidatePath } from 'next/cache';
import { readSettings, writeSettings, type AppSettings } from '@/lib/settings';
import { clearPcoCache } from '@/lib/pco';
import { receiverManager } from '@/lib/ssc';

// ─── Load ──────────────────────────────────────────────────────────────────────

export async function loadSettingsAction(): Promise<AppSettings> {
  return readSettings();
}

// ─── Save (PCO credentials + service type) ────────────────────────────────────

export async function savePcoSettingsAction(
  patch: Pick<AppSettings, 'pcoAppId' | 'pcoSecret' | 'serviceTypeId'>
): Promise<{ success: boolean; error?: string }> {
  try {
    const current = await readSettings();
    await writeSettings({ ...current, ...patch });
    clearPcoCache(); // force next sync to use new credentials
    revalidatePath('/admin');
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}

// ─── Save + apply receivers (no restart needed) ────────────────────────────────

export async function saveReceiversAction(
  receivers: AppSettings['receivers']
): Promise<{ success: boolean; error?: string }> {
  try {
    const current = await readSettings();
    await writeSettings({ ...current, receivers });

    // Immediately reconfigure the live UDP bridge
    const ips = receivers.map(r => r.ip).filter(Boolean);
    receiverManager.reinitialize(ips);

    revalidatePath('/admin');
    revalidatePath('/micboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}

// ─── Save monitor split ───────────────────────────────────────────────────────

export async function saveMonitorLayoutAction(
  monitor1RfKeys: string[],
  monitor2RfKeys: string[]
): Promise<{ success: boolean; error?: string }> {
  try {
    const current = await readSettings();
    await writeSettings({ ...current, monitor1RfKeys, monitor2RfKeys });
    revalidatePath('/admin');
    revalidatePath('/micboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}

// ─── UDP test-connection ping ─────────────────────────────────────────────────

export async function testConnectionAction(
  ip: string
): Promise<{ online: boolean; latencyMs?: number }> {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    const start  = Date.now();
    let   done   = false;

    const finish = (online: boolean) => {
      if (done) return;
      done = true;
      try { socket.close(); } catch { /* ignore */ }
      resolve(online ? { online: true, latencyMs: Date.now() - start } : { online: false });
    };

    const timer = setTimeout(() => finish(false), 2_000);

    socket.once('message', () => { clearTimeout(timer); finish(true); });
    socket.once('error',   () => { clearTimeout(timer); finish(false); });

    socket.bind(undefined, undefined, () => {
      const msg = Buffer.from(
        JSON.stringify({ osc: { state: { subscribe: { to: '/', lifetime: 5 } } } })
      );
      socket.send(msg, 45, ip, err => {
        if (err) { clearTimeout(timer); finish(false); }
      });
    });
  });
}

// ─── Heartbeat snapshot for admin status panel ────────────────────────────────

export async function getHeartbeatAction(): Promise<
  { ip: string; lastSeen: number; isAlive: boolean }[]
> {
  return receiverManager.getHeartbeat();
}
