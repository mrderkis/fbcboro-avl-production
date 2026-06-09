import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { readSettings, buildChannelMap } from '@/lib/settings';
import type { CardState } from '@/app/micboard/MicboardClient';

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
}> {
  const settings = await readSettings();
  const ipChannelToRf = buildChannelMap(settings, process.env.RECEIVER_IPS);

  type PoolShape = Partial<DataPool> & { hardwareNames?: Record<string, string> };
  let pool: PoolShape = {};
  try {
    pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as PoolShape;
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

  return { cards, ipChannelToRf };
}
