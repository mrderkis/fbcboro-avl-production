import { readFile, readdir, stat } from 'fs/promises';
import path from 'path';
import type { DataPool, PcoPlanItem } from '@/lib/pco';
import { fetchPlanItems } from '@/lib/pco';
import { readSettings } from '@/lib/settings';
import { readStagePositions, listStageObjects } from '@/lib/stage-positions';
import { readUiConfig } from '@/lib/uiConfig';
import { StagePlotCanvas, type StageMember } from './StagePlotCanvas';

// ─── Paths ────────────────────────────────────────────────────────────────────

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

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
  stageImage?: string;
  fullscreen?: boolean;
  initialReversed?: boolean;
  backgroundIsStream?: boolean;
  backgroundRotateDeg?: number;
}

// ─── Server Component ─────────────────────────────────────────────────────────

export async function StagePlot({ stageImage = '/stage-bg.jpg', fullscreen = false, initialReversed = true, backgroundIsStream = false, backgroundRotateDeg = 0 }: Props) {
  const [settings, photoMap, uiConfig] = await Promise.all([readSettings(), buildPhotoMap(), readUiConfig()]);

  // ── Build IP → RF map (env var takes precedence over settings, matching micboard logic) ──
  const receiverIps =
    process.env.RECEIVER_IPS ?? settings.receivers.map(r => r.ip).join(',');
  const ipList = (receiverIps || '').split(',').map(s => s.trim()).filter(Boolean);

  const ipChannelToRf: Record<string, string> = {};
  ipList.forEach((ip, idx) => {
    const base = idx * 2 + 1;
    ipChannelToRf[`${ip}:1`] = `RF${base}`;
    ipChannelToRf[`${ip}:2`] = `RF${base + 1}`;
  });

  // ── Read stage-positions.json + available stage-object palette ──────────────
  const [initialStagePositions, stageObjectChoices] = await Promise.all([
    readStagePositions(),
    listStageObjects(),
  ]);

  // ── Read data-pool.json (written by syncPCOToDataPool in pco.ts) ────────────
  let members: StageMember[] = [];
  let planTitle = '';
  let planDate  = '';
  let planId: string | null = null;

  try {
    const raw    = await readFile(DATA_POOL_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<DataPool>;

    const hasData =
      (Array.isArray(parsed.vocalists) && parsed.vocalists.length > 0) ||
      (Array.isArray(parsed.band)      && parsed.band.length      > 0);

    if (hasData) {
      planId    = parsed.planId    ?? null;
      planTitle = parsed.planTitle ?? '';
      planDate  = parsed.planDate  ?? '';

      const toMember = (m: { id: string; name: string; position: string; micAssignment: string | null }, team: 'Vocalists' | 'Band') => ({
        id:            m.id,
        name:          m.name,
        position:      m.position,
        team,
        micAssignment: m.micAssignment || null,
      });

      members = [
        ...(parsed.vocalists ?? []).map(m => toMember(m, 'Vocalists')),
        ...(parsed.band      ?? []).map(m => toMember(m, 'Band')),
      ];
    }
  } catch {
    // data-pool.json missing, malformed, or empty ({}) — show the waiting state.
  }

  // ── Plan items (only fetched on the admin /stage-plot view; kiosks skip it) ──
  let planItems: PcoPlanItem[] = [];
  if (!fullscreen && planId) {
    try {
      planItems = await fetchPlanItems(planId);
      console.log(`[StagePlot] Fetched ${planItems.length} plan item(s) for plan ${planId}`);
    } catch (err) {
      console.error('[StagePlot] fetchPlanItems failed:', err instanceof Error ? err.message : err);
    }
  } else if (!fullscreen) {
    console.warn('[StagePlot] No planId in data-pool.json — picker disabled');
  }

  // ── Fallback: PCO sync hasn't run yet, or no vocalists have RF assignments ──
  if (members.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center w-full min-h-[360px] bg-zinc-900 rounded-2xl border border-zinc-800">
        <div className="text-center p-10">
          {/* Mic icon */}
          <div className="w-16 h-16 mx-auto mb-5 rounded-full bg-zinc-800 flex items-center justify-center">
            <svg
              className="w-8 h-8 text-zinc-500"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={1.5}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z"
              />
            </svg>
          </div>

          <h2 className="text-white text-xl font-semibold tracking-tight">
            Waiting for Data
          </h2>
          <p className="text-zinc-400 text-sm mt-2 max-w-xs mx-auto leading-relaxed">
            Run a PCO sync to populate the stage plot. Vocalists and band
            members appear here once Planning Center data is available.
          </p>

          {/* Hint strip */}
          <div className="mt-6 flex items-center justify-center gap-2 text-xs text-zinc-600 font-mono">
            <span className="bg-zinc-800 px-2.5 py-1 rounded">
              syncPCOToDataPool()
            </span>
            <span>→</span>
            <span className="bg-zinc-800 px-2.5 py-1 rounded">
              data-pool.json
            </span>
          </div>
        </div>
      </div>
    );
  }

  // ── Full stage canvas ────────────────────────────────────────────────────────
  return (
    <StagePlotCanvas
      members={members}
      stageImage={stageImage}
      planTitle={planTitle}
      planDate={planDate}
      ipChannelToRf={ipChannelToRf}
      initialStagePositions={initialStagePositions}
      fullscreen={fullscreen}
      initialReversed={initialReversed}
      photoMap={photoMap}
      backgroundIsStream={backgroundIsStream}
      backgroundRotateDeg={backgroundRotateDeg}
      planItems={planItems}
      stageObjectChoices={stageObjectChoices}
      stageConfig={uiConfig.stage}
      peopleConfig={uiConfig.people}
    />
  );
}
