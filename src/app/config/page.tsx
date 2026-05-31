export const dynamic = 'force-dynamic';

import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import { readUiConfig } from '@/lib/uiConfig';
import { ConfigClient, type StageCardRef } from './ConfigClient';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

export default async function ConfigPage() {
  const config = await readUiConfig();

  // Pool members with a mic assignment are the cards eligible for per-card stage
  // overrides. Their rfKey (micAssignment) is the override key. Read the pool
  // directly the same way the monitor pages do — there's no shared reader.
  let pool: Partial<DataPool> = {};
  try {
    pool = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as Partial<DataPool>;
  } catch { /* missing or malformed pool — no per-card list */ }

  const seen = new Set<string>();
  const stageCards: StageCardRef[] = [];
  for (const m of [...(pool.vocalists ?? []), ...(pool.band ?? [])]) {
    const rfKey = m.micAssignment;
    if (!rfKey || seen.has(rfKey)) continue;
    seen.add(rfKey);
    stageCards.push({ rfKey, name: m.name, position: m.position });
  }

  return <ConfigClient initialConfig={config} stageCards={stageCards} />;
}
