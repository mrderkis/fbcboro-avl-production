import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { readSettings, buildChannelMap } from '@/lib/settings';
import type { CardState } from '@/app/micboard/MicboardClient';
import { MicCheckClient } from './MicCheckClient';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

export default async function MicCheckPage() {
  const settings = await readSettings();
  const ipChannelToRf = buildChannelMap(settings, process.env.RECEIVER_IPS);
  const RF_KEYS = [...new Set(Object.values(ipChannelToRf))];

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
      frequency:     null,
      receiverIp:    ipCh?.ip ?? null,
      receiverCh:    ipCh?.ch ?? null,
    };
  });

  const micCheckCards = allCards.filter(c => c.name !== '');

  return (
    <MicCheckClient
      initialCards={micCheckCards}
      ipChannelToRf={ipChannelToRf}
    />
  );
}
