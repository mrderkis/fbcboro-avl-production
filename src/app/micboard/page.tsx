import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { readSettings } from '@/lib/settings';
import { MicboardClient, type CardState } from './MicboardClient';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

/**
 * Maps IP:Channel pairs to RF keys based on the order of receivers.
 * First IP = RF1/RF2, Second IP = RF3/RF4, etc.
 */
function buildIpChannelMap(ips: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  ips.forEach((ip, idx) => {
    const rfBase = idx * 2 + 1;
    map[`${ip}:1`] = `RF${rfBase}`;
    map[`${ip}:2`] = `RF${rfBase + 1}`;
  });
  return map;
}

export default async function MicboardPage() {
  // 1. Load Settings (to get dynamic Receiver count and Monitor assignments)
  const settings = await readSettings();
  const receiverIps = process.env.RECEIVER_IPS 
    ?? settings.receivers.map(r => r.ip).join(',');
  
  const ipList = (receiverIps || '').split(',').map(s => s.trim()).filter(Boolean);
  const totalChannels = ipList.length * 2;

  // 2. Generate dynamic RF keys based on the receiver count (RF1 to RF_N)
  const RF_KEYS = Array.from({ length: totalChannels }, (_, i) => `RF${i + 1}`);

  // 3. Read the Data Pool (PCO info and cached hardware names)
  type PoolShape = Partial<DataPool> & { hardwareNames?: Record<string, string> };
  let pool: PoolShape = {};

  try {
    const raw = await readFile(DATA_POOL_PATH, 'utf-8');
    pool = JSON.parse(raw) as PoolShape;
  } catch {
    // Handle missing or malformed pool file
  }

  // 4. Map PCO assignments to their RF keys
  const rfAssignments = new Map<string, { name: string; position: string }>();
  const allMembers = [
    ...(pool.vocalists ?? []),
    ...(pool.band      ?? []),
  ];

  for (const m of allMembers) {
    if (m.micAssignment) {
      rfAssignments.set(m.micAssignment, { name: m.name, position: m.position });
    }
  }

  const hwNames = pool.hardwareNames ?? {};

  // 5. Build IP→RF map first, then invert for control coordinates
  const ipChannelToRf = buildIpChannelMap(ipList);

  const rfToIpCh: Record<string, { ip: string; ch: 1 | 2 }> = {};
  for (const [key, rfKey] of Object.entries(ipChannelToRf)) {
    const colonIdx = key.lastIndexOf(':');
    rfToIpCh[rfKey] = {
      ip: key.slice(0, colonIdx),
      ch: key.slice(colonIdx + 1) === '1' ? 1 : 2,
    };
  }

  // 6. Build Initial Card States
  const initialCards: CardState[] = RF_KEYS.map(rfKey => {
    const assignment = rfAssignments.get(rfKey);
    const ipCh = rfToIpCh[rfKey];
    return {
      rfKey,
      name:          assignment?.name     ?? '',
      position:      assignment?.position ?? '',
      hardwareName:  hwNames[rfKey]       ?? '',
      battery:       null,
      mute:          null,
      signal:        null,
      txConnected:   true,
      activeAntenna: null,
      receiverIp:    ipCh?.ip ?? null,
      receiverCh:    ipCh?.ch ?? null,
    };
  });

  return (
    <MicboardClient
      variant="grid"
      initialCards={initialCards}
      ipChannelToRf={ipChannelToRf}
      planTitle={pool.planTitle ?? ''}
      planDate={pool.planDate   ?? ''}
      lastSynced={pool.lastSynced ?? ''}
      monitor1RfKeys={settings.monitor1RfKeys}
      monitor2RfKeys={settings.monitor2RfKeys}
    />
  );
}