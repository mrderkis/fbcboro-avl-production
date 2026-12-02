export const dynamic = 'force-dynamic';

import { readdir, stat } from 'fs/promises';
import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool, PcoPlanItem } from '@/lib/pco';
import { fetchPlanItems } from '@/lib/pco';
import { readSettings, buildChannelMap, buildFrequencyMap } from '@/lib/settings';
import { MonitorDisplayClient } from '@/components/MonitorDisplayClient';
import { PlanOrderPanel } from '@/components/PlanOrderPanel';
import { resolveBoardSlots } from '@/config/monitorLayout';
import { findAcousticVocalistRf, resolveAcousticRf } from '@/app/mic-check/acousticSwap';
import { readUiConfig } from '@/lib/uiConfig';
import type { CardState } from '@/app/micboard/MicboardClient';
import { applySheetRoster } from '@/lib/sheetRoster';
import { readRuntime, type ArchivedItem } from '@/lib/live/runtimeStore';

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

  const rfAssignments = new Map<string, { name: string; position: string; nickname?: string; status?: string }>();
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    if (m.micAssignment) rfAssignments.set(m.micAssignment, { name: m.name, position: m.position, nickname: m.nickname, status: m.status });
  }
  // RF_IEM sheet overrides PCO: "NA" vacates a mic, sheet names fill empty ones.
  const vacant = await applySheetRoster(rfAssignments);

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
      hardwareName:  vacant.has(rfKey) ? '' : (hwNames[rfKey] ?? ''),
      vacant:        vacant.has(rfKey),
      battery:       null,
      mute:          null,
      signal:        null,
      txConnected:   true,
      activeAntenna: null,
      frequency:     freqMap[rfKey]       ?? null,
      receiverIp:    ipCh?.ip ?? null,
      receiverCh:    ipCh?.ch ?? null,
      status:        assignment?.status,
    };
  });

  // Slot-driven layout — see /src/config/monitorLayout.ts for the order lists.
  // Both monitors' slot lists go to the client: the acoustic-adjacency swap
  // treats the two screens as one board, so a card can move between them.
  const receiverIps = settings.receivers.map(r => r.ip);
  const boardSlots  = resolveBoardSlots(receiverIps, ipChannelToRf);
  const acousticPco = findAcousticVocalistRf([...(pool.vocalists ?? []), ...(pool.band ?? [])]);
  // Pair only when the SAME person is on the vocal mic and acoustic, judged on
  // the effective names (PCO + RF_IEM sheet), so a sheet swap can't mis-pair.
  const acousticRf  = resolveAcousticRf(
    acousticPco,
    Object.fromEntries([...rfAssignments].map(([k, a]) => [k, a.name])),
  );

  // Plan items for the right-side info panel — seeds the first paint only.
  // After that PlanOrderPanel updates itself from the `pco:sync` socket event,
  // so a reordered plan reaches the screen without a refresh.
  //
  // Prefer the plan snapshot already saved in live-runtime.json (written by the
  // Live operator from data it already pulled), so this page never blocks on a
  // Planning Center round trip. Only when there's no snapshot for the current
  // plan do we fall back to fetchPlanItems (cached; empty array if PCO is down).
  let planItems: PcoPlanItem[] = [];
  if (pool.planId) {
    try {
      const runtime = await readRuntime();
      const snapshot = runtime.plans[pool.planId]?.items ?? [];
      planItems = snapshot.map(toPlanItem);
    } catch { /* unreadable runtime — fall through to PCO */ }

    if (planItems.length === 0) {
      try {
        planItems = await fetchPlanItems(pool.planId);
      } catch (err) {
        console.warn('[monitor2] fetchPlanItems failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  return (
    <MonitorDisplayClient
      initialCards={allCards}
      boardSlots={boardSlots}
      initialAcousticRf={acousticRf}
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

/** live-runtime.json snapshot item -> the shape PlanOrderPanel renders.
 *  Snapshot items are stored in plan order, so position stands in for PCO's
 *  `sequence`; header items carry no `header` of their own. */
function toPlanItem(item: ArchivedItem, index: number): PcoPlanItem {
  const t = (item.itemType ?? 'item').toLowerCase();
  const itemType: PcoPlanItem['itemType'] =
    t === 'song' || t === 'header' || t === 'media' ? t : 'item';
  return {
    id:       item.id,
    title:    item.title,
    sequence: index + 1,
    itemType,
    header:   itemType === 'header' ? null : (item.header ?? null),
  };
}
