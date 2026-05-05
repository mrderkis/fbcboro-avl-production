export const dynamic = 'force-dynamic';

import { readFile, readdir, stat } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { readSettings, buildChannelMap, buildFrequencyMap } from '@/lib/settings';
import { MicboardClient, type CardState } from './MicboardClient';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');
const IMAGES_DIR     = path.join(process.cwd(), 'public', 'images');

async function buildPhotoMap(): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  try {
    const entries = await readdir(IMAGES_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const s = await stat(path.join(IMAGES_DIR, entry.name));
      if (!s.isDirectory()) continue;
      const files = await readdir(path.join(IMAGES_DIR, entry.name));
      const img = files.find(f => /\.(png|jpe?g|webp)$/i.test(f));
      if (img) {
        const url       = `/images/${encodeURIComponent(entry.name)}/${encodeURIComponent(img)}`;
        const canonical = entry.name.toLowerCase().replace(/_/g, ' ');
        map[entry.name]               = url;
        map[entry.name.toLowerCase()] = url;
        map[canonical]                = url;
      }
    }
  } catch { /* images dir missing */ }
  return map;
}


export default async function MicboardPage() {
  // 1. Load Settings (to get dynamic Receiver count and Monitor assignments)
  const [settings, photoMap] = await Promise.all([readSettings(), buildPhotoMap()]);

  const ipChannelToRf = buildChannelMap(settings, process.env.RECEIVER_IPS);
  const freqMap       = buildFrequencyMap(settings, process.env.RECEIVER_IPS);
  const RF_KEYS = [...new Set(Object.values(ipChannelToRf))];

  type PoolShape = Partial<DataPool> & { hardwareNames?: Record<string, string> };
  let pool: PoolShape = {};

  try {
    const raw = await readFile(DATA_POOL_PATH, 'utf-8');
    pool = JSON.parse(raw) as PoolShape;
  } catch {
    // Handle missing or malformed pool file
  }

  const rfAssignments = new Map<string, { name: string; position: string; nickname?: string }>();
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    if (m.micAssignment) {
      rfAssignments.set(m.micAssignment, { name: m.name, position: m.position, nickname: m.nickname });
    }
  }

  const hwNames = pool.hardwareNames ?? {};

  const rfToIpCh: Record<string, { ip: string; ch: 1 | 2 }> = {};
  for (const [key, rfKey] of Object.entries(ipChannelToRf)) {
    const colonIdx = key.lastIndexOf(':');
    rfToIpCh[rfKey] = {
      ip: key.slice(0, colonIdx),
      ch: key.slice(colonIdx + 1) === '1' ? 1 : 2,
    };
  }

  const initialCards: CardState[] = RF_KEYS.map(rfKey => {
    const assignment = rfAssignments.get(rfKey);
    const ipCh = rfToIpCh[rfKey];
    return {
      rfKey,
      name:          assignment?.name     ?? '',
      nickname:      assignment?.nickname,
      position:      assignment?.position ?? '',
      hardwareName:  hwNames[rfKey]       ?? '',
      battery:       null,
      mute:          null,
      signal:        null,
      txConnected:   true,
      activeAntenna: null,
      frequency:     freqMap[rfKey]       ?? null,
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
      photoMap={photoMap}
      songAssignments={pool.songAssignments ?? []}
    />
  );
}