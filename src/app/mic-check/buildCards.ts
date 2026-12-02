import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { readSettings, buildChannelMap, buildFrequencyMap } from '@/lib/settings';
import type { CardState } from '@/app/micboard/MicboardClient';
import { findAcousticVocalistRf, resolveAcousticRf } from './acousticSwap';
import { applySheetRoster } from '@/lib/sheetRoster';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

/**
 * Canonical mic order shown across the producer board — RF1–RF12, the three
 * choir mics, then acoustic. The persistent /mic-check/prod view always shows
 * all 16 in this order (unassigned ones render "NA").
 */
export const CANONICAL_RF_KEYS = [
  'RF1', 'RF2', 'RF3', 'RF4', 'RF5', 'RF6', 'RF7', 'RF8', 'RF9', 'RF10', 'RF11', 'RF12',
  'MC1', 'MC2', 'MC3', 'ACOUSTIC',
] as const;

/**
 * Build the full ordered card list + the ip:channel→rfKey map for the mic-check
 * views. Reads only settings + the local data-pool.json (no external API).
 * Every canonical key is present (assignment-less ones have empty name).
 */
export async function buildMicCheckData(): Promise<{
  cards: CardState[];
  ipChannelToRf: Record<string, string>;
  nameByRf: Record<string, string>;
  /** RF key of the vocalist who is also on acoustic, or null. */
  acousticRf: string | null;
}> {
  const settings = await readSettings();
  const ipChannelToRf = buildChannelMap(settings, process.env.RECEIVER_IPS);
  // Configured frequencies seed the pills before any receiver reports in; a live
  // /rx{ch}/frequency reading overrides them over the socket.
  const freqMap       = buildFrequencyMap(settings, process.env.RECEIVER_IPS);

  type PoolShape = Partial<DataPool> & { hardwareNames?: Record<string, string> };
  let pool: PoolShape = {};
  try {
    pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as PoolShape;
  } catch { /* missing or malformed pool */ }

  const rfAssignments = new Map<string, { name: string; position: string; nickname?: string; status?: string }>();
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    if (m.micAssignment) rfAssignments.set(m.micAssignment, { name: m.name, position: m.position, nickname: m.nickname, status: m.status });
  }
  // RF_IEM sheet overrides PCO: "NA" vacates a mic, sheet names fill empty ones.
  const vacant  = await applySheetRoster(rfAssignments);
  const hwNames = pool.hardwareNames ?? {};

  // rfKey → full name + the acoustic pairing, so the board's first paint already
  // has the acoustic-adjacency layout (the client then refreshes both every 30s).
  const nameByRf: Record<string, string> = {};
  for (const [rfKey, a] of rfAssignments) nameByRf[rfKey] = a.name;
  const acousticPco = findAcousticVocalistRf([...(pool.vocalists ?? []), ...(pool.band ?? [])]);
  // Pair only when the SAME person is on the vocal mic and acoustic, judged on
  // the effective names (PCO + RF_IEM sheet), so a sheet swap can't mis-pair.
  const acousticRf  = resolveAcousticRf(
    acousticPco,
    Object.fromEntries([...rfAssignments].map(([k, a]) => [k, a.name])),
  );

  const rfToIpCh: Record<string, { ip: string; ch: 1 | 2 }> = {};
  for (const [key, rfKey] of Object.entries(ipChannelToRf)) {
    const colonIdx = key.lastIndexOf(':');
    rfToIpCh[rfKey] = { ip: key.slice(0, colonIdx), ch: key.slice(colonIdx + 1) === '1' ? 1 : 2 };
  }

  // Union of the canonical list and whatever the channel map actually defines,
  // in canonical order (canon first, then any extras), so we always render 16.
  const extras = Object.values(ipChannelToRf).filter(k => !CANONICAL_RF_KEYS.includes(k as typeof CANONICAL_RF_KEYS[number]));
  const orderedKeys = [...CANONICAL_RF_KEYS, ...extras];

  const cards: CardState[] = orderedKeys.map(rfKey => {
    const assignment = rfAssignments.get(rfKey);
    const ipCh = rfToIpCh[rfKey];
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

  return { cards, ipChannelToRf, nameByRf, acousticRf };
}
