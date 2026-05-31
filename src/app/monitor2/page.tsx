export const dynamic = 'force-dynamic';

import { readdir, stat } from 'fs/promises';
import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool, PcoPlanItem } from '@/lib/pco';
import { fetchPlanItems } from '@/lib/pco';
import { readSettings, buildChannelMap, buildFrequencyMap } from '@/lib/settings';
import { MonitorDisplayClient } from '@/components/MonitorDisplayClient';
import { PlanOrderPanel } from '@/components/PlanOrderPanel';
import { monitorLayout, resolveSlot } from '@/config/monitorLayout';
import { readUiConfig } from '@/lib/uiConfig';
import type { CardState } from '@/app/micboard/MicboardClient';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');
const IMAGES_DIR     = path.join(process.cwd(), 'public', 'images');


async function buildPhotoMap(): Promise<Record<string, string[]>> {
  const map: Record<string, string[]> = {};
  try {
    const entries = await readdir(IMAGES_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const folderPath = path.join(IMAGES_DIR, entry.name);
      const s = await stat(folderPath);
      if (!s.isDirectory()) continue;
      const files = await readdir(folderPath);
      const imgs = files.filter(f => /\.(png|jpe?g|webp)$/i.test(f));
      if (imgs.length > 0) {
        const folder    = encodeURIComponent(entry.name);
        const urls      = imgs.map(f => `/images/${folder}/${encodeURIComponent(f)}`);
        const canonical = entry.name.toLowerCase().replace(/_/g, ' ');
        map[entry.name]               = urls;
        map[entry.name.toLowerCase()] = urls;
        map[canonical]                = urls;
      }
    }
  } catch { /* images dir missing — return empty map */ }
  return map;
}

export default async function Monitor2Page() {
  const [settings, photoMap, uiConfig] = await Promise.all([readSettings(), buildPhotoMap(), readUiConfig()]);

  const ipChannelToRf = buildChannelMap(settings, process.env.RECEIVER_IPS);
  const freqMap       = buildFrequencyMap(settings, process.env.RECEIVER_IPS);
  const RF_KEYS = [...new Set(Object.values(ipChannelToRf))];

  type PoolShape = Partial<DataPool> & { hardwareNames?: Record<string, string> };
  let pool: PoolShape = {};
  try {
    const raw = await readFile(DATA_POOL_PATH, 'utf-8');
    pool = JSON.parse(raw) as PoolShape;
  } catch { /* missing or malformed pool */ }

  const rfAssignments = new Map<string, { name: string; position: string; nickname?: string }>();
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    if (m.micAssignment) rfAssignments.set(m.micAssignment, { name: m.name, position: m.position, nickname: m.nickname });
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

  // Slot-driven layout — see /src/config/monitorLayout.ts for the order list.
  const receiverIps   = settings.receivers.map(r => r.ip);
  const cardByRfKey   = new Map(allCards.map(c => [c.rfKey, c]));
  const monitor2Cards = monitorLayout.monitor2Slots
    .map(slot => resolveSlot(slot, receiverIps, ipChannelToRf))
    .map(rfKey => (rfKey ? cardByRfKey.get(rfKey) : undefined))
    .filter((c): c is CardState => c !== undefined);

  // Plan items for the right-side info panel. fetchPlanItems is cached and
  // honors the Sunday quiet window — it returns an empty array if PCO is
  // unreachable, which simply renders an empty panel.
  let planItems: PcoPlanItem[] = [];
  if (pool.planId) {
    try {
      planItems = await fetchPlanItems(pool.planId);
    } catch (err) {
      console.warn('[monitor2] fetchPlanItems failed:', err instanceof Error ? err.message : err);
    }
  }

  return (
    <MonitorDisplayClient
      initialCards={monitor2Cards}
      ipChannelToRf={ipChannelToRf}
      bgImage="/background/RIGHT SCREEN.png"
      photoMap={photoMap}
      songAssignments={pool.songAssignments ?? []}
      monitorKey="monitor2"
      monitorConfig={uiConfig.monitor2}
      peopleConfig={uiConfig.people}
      rightPanel={
        <PlanOrderPanel
          initialPlanItems={planItems}
          initialSongAssignments={pool.songAssignments ?? []}
        />
      }
    />
  );
}
