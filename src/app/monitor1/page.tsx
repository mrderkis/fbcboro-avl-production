import { readdir, stat } from 'fs/promises';
import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { readSettings, buildChannelMap, buildFrequencyMap } from '@/lib/settings';
import { MonitorDisplayClient } from '@/components/MonitorDisplayClient';
import type { CardState } from '@/app/micboard/MicboardClient';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');
const IMAGES_DIR     = path.join(process.cwd(), 'public', 'images');

// Scans /public/images/ to build hwName → URL map.
// Each sub-folder is named after the receiver/hardware name;
// the first image file inside becomes the photo URL.
async function buildPhotoMap(): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  try {
    const entries = await readdir(IMAGES_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const folderPath = path.join(IMAGES_DIR, entry.name);
      const s = await stat(folderPath);
      if (!s.isDirectory()) continue;
      const files = await readdir(folderPath);
      const img = files.find(f => /\.(png|jpe?g|webp)$/i.test(f));
      if (img) {
        const folder    = encodeURIComponent(entry.name);
        const file      = encodeURIComponent(img);
        const url       = `/images/${folder}/${file}`;
        const canonical = entry.name.toLowerCase().replace(/_/g, ' ');
        map[entry.name]               = url; // "Olivia_R"
        map[entry.name.toLowerCase()] = url; // "olivia_r"
        map[canonical]                = url; // "olivia r"
      }
    }
  } catch { /* images dir missing — return empty map */ }
  return map;
}

export default async function Monitor1Page() {
  const [settings, photoMap] = await Promise.all([readSettings(), buildPhotoMap()]);

  const ipChannelToRf = buildChannelMap(settings, process.env.RECEIVER_IPS);
  const freqMap       = buildFrequencyMap(settings, process.env.RECEIVER_IPS);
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
    const ipCh       = rfToIpCh[rfKey];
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
      frequency:     freqMap[rfKey]       ?? null,
      receiverIp:    ipCh?.ip ?? null,
      receiverCh:    ipCh?.ch ?? null,
    };
  });

  const monitor1Cards = allCards.filter(c => settings.monitor1RfKeys.includes(c.rfKey));

  return (
    <MonitorDisplayClient
      initialCards={monitor1Cards}
      ipChannelToRf={ipChannelToRf}
      bgImage="/background/LEFT SCREEN.png"
      photoMap={photoMap}
    />
  );
}
