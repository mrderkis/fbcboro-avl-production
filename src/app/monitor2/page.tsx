import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { readSettings } from '@/lib/settings';
import { MonitorDisplayClient } from '@/components/MonitorDisplayClient';
import type { CardState } from '@/app/micboard/MicboardClient';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

function buildIpChannelMap(ips: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  ips.forEach((ip, idx) => {
    const rfBase = idx * 2 + 1;
    map[`${ip}:1`] = `RF${rfBase}`;
    map[`${ip}:2`] = `RF${rfBase + 1}`;
  });
  return map;
}

export default async function Monitor2Page() {
  const settings = await readSettings();
  const receiverIps = process.env.RECEIVER_IPS ?? settings.receivers.map(r => r.ip).join(',');
  const ipList = (receiverIps || '').split(',').map(s => s.trim()).filter(Boolean);
  const totalChannels = ipList.length * 2;
  const RF_KEYS = Array.from({ length: totalChannels }, (_, i) => `RF${i + 1}`);

  type PoolShape = Partial<DataPool> & { hardwareNames?: Record<string, string> };
  let pool: PoolShape = {};
  try {
    const raw = await readFile(DATA_POOL_PATH, 'utf-8');
    pool = JSON.parse(raw) as PoolShape;
  } catch { /* missing or malformed pool */ }

  const rfAssignments = new Map<string, { name: string; position: string }>();
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    if (m.micAssignment) rfAssignments.set(m.micAssignment, { name: m.name, position: m.position });
  }

  const hwNames = pool.hardwareNames ?? {};
  const ipChannelToRf = buildIpChannelMap(ipList);

  const rfToIpCh: Record<string, { ip: string; ch: 1 | 2 }> = {};
  for (const [key, rfKey] of Object.entries(ipChannelToRf)) {
    const colonIdx = key.lastIndexOf(':');
    rfToIpCh[rfKey] = { ip: key.slice(0, colonIdx), ch: key.slice(colonIdx + 1) === '1' ? 1 : 2 };
  }

  const allCards: CardState[] = RF_KEYS.map(rfKey => {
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

  const monitor2Cards = allCards.filter(c => settings.monitor2RfKeys.includes(c.rfKey));

  console.log('[Monitor2] monitor2RfKeys:', settings.monitor2RfKeys);
  console.log('[Monitor2] allCards rfKeys:', allCards.map(c => c.rfKey));
  console.log('[Monitor2] filtered card count:', monitor2Cards.length);

  return (
    <MonitorDisplayClient
      initialCards={monitor2Cards}
      ipChannelToRf={ipChannelToRf}
    />
  );
}
