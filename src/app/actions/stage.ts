'use server';

import { readFile } from 'fs/promises';
import path from 'path';
import type { DataPool } from '@/lib/pco';
import {
  readStagePositions,
  writeStagePositions,
  type StageAsset,
  type StageTextLabel,
  type PuckPosition,
  type Scene,
} from '@/lib/stage-positions';
import { getIo } from '@/lib/io-singleton';

// ─── Read ──────────────────────────────────────────────────────────────────────

export async function getStagePositions() {
  return readStagePositions();
}

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

/** Same shape StagePlot.tsx server-renders — kept in sync deliberately. */
export interface StageMemberDTO {
  id:            string;
  name:          string;
  position:      string;
  team:          'Vocalists' | 'Band';
  micAssignment: string | null;
}

/**
 * The *whole* current roster, read from the local data-pool.json (no PCO call —
 * the 5-minute server-side sync already keeps that file fresh).
 *
 * The canvas previously only patched name/position onto members it already had,
 * so anyone added to or dropped from the plan after the page loaded never showed
 * up on the kiosk screens until someone reloaded the browser. Returning the full
 * list lets the canvas add and remove pucks hands-free.
 */
export async function loadStageMembersAction(): Promise<StageMemberDTO[]> {
  let parsed: Partial<DataPool> = {};
  try {
    parsed = JSON.parse(await readFile(DATA_POOL_PATH, 'utf-8')) as Partial<DataPool>;
  } catch {
    return [];
  }

  const toMember = (
    m: { id: string; name: string; position: string; micAssignment: string | null },
    team: 'Vocalists' | 'Band',
  ): StageMemberDTO => ({
    id:            m.id,
    name:          m.name,
    position:      m.position,
    team,
    micAssignment: m.micAssignment || null,
  });

  return [
    ...(parsed.vocalists ?? []).map(m => toMember(m, 'Vocalists')),
    ...(parsed.band      ?? []).map(m => toMember(m, 'Band')),
  ];
}

// ─── Scene management ──────────────────────────────────────────────────────────

/**
 * Persist puck positions for a specific scene without changing the active scene.
 * Preserves all other scene metadata (pcoItemId, label, etc.).
 */
export async function saveScene(
  sceneId: string,
  positions: Record<string, PuckPosition>,
): Promise<void> {
  console.log(`[saveScene] sceneId=${sceneId}, ${Object.keys(positions).length} pucks`);
  const data     = await readStagePositions();
  const existing = data.scenes[sceneId];

  data.scenes[sceneId] = {
    id:    sceneId,
    label: existing?.label ?? sceneId,
    ...(existing?.pcoItemId   ? { pcoItemId:   existing.pcoItemId   } : {}),
    ...(existing?.pcoItemName ? { pcoItemName: existing.pcoItemName } : {}),
    puckPositions: positions,
  };

  await writeStagePositions(data);
  console.log(`[saveScene] wrote ${sceneId}`);
}

/**
 * Switch the active scene, persist the change, and push a real-time
 * 'stage:scene-change' event to all connected browsers so canvases animate.
 *
 * The event payload includes merged positions (default ← new scene) so clients
 * can animate without an extra round-trip.
 */
export async function setActiveScene(sceneId: string): Promise<void> {
  // Scene switching is ephemeral: we broadcast to all clients via websocket but
  // never persist the cursor to disk. That way a page refresh always lands on
  // the 'default' scene (which IS the persisted home base).
  const data = await readStagePositions();

  const io = getIo();
  if (io) {
    io.emit('stage:scene-change', {
      sceneId,
      defaultPositions: data.scenes['default']?.puckPositions ?? {},
      scenePositions:   data.scenes[sceneId]?.puckPositions   ?? {},
    });
  }
}

/**
 * Create or update a scene's metadata (label, pcoItemId, pcoItemName).
 * Existing puck positions are preserved; use saveScene to update positions.
 */
export async function upsertScene(
  scene: Omit<Scene, 'puckPositions'>,
): Promise<void> {
  const data     = await readStagePositions();
  const existing = data.scenes[scene.id];

  data.scenes[scene.id] = {
    ...scene,
    puckPositions: existing?.puckPositions ?? {},
  };

  await writeStagePositions(data);
}

// ─── Asset management ──────────────────────────────────────────────────────────

/**
 * Replace the full stageAssets array and broadcast the new list so other
 * connected clients (kiosks especially) stay in sync without a refresh.
 * Called after any asset add/move/delete/resize.
 */
export async function updateAssets(assets: StageAsset[]): Promise<void> {
  const data       = await readStagePositions();
  data.stageAssets = assets;
  await writeStagePositions(data);

  getIo()?.emit('stage:assets-update', { assets });
}

/**
 * Replace the full stageTextLabels array and broadcast for cross-client sync.
 */
export async function updateTextLabels(labels: StageTextLabel[]): Promise<void> {
  const data            = await readStagePositions();
  data.stageTextLabels  = labels;
  await writeStagePositions(data);

  getIo()?.emit('stage:text-update', { labels });
}

// ─── PCO item selection ────────────────────────────────────────────────────────

const STAGE_W = 1920;

function isVocalistKey(k: string): boolean {
  return /^RF\d+/i.test(k);
}

function rfNum(k: string): number {
  const m = k.match(/^RF(\d+)/i);
  return m ? parseInt(m[1]!, 10) : 999;
}

/**
 * For Pre-Service items: split vocalists L/R based on which side of the stage
 * they're currently on, then stack each side into a clean column.
 * Band positions are left untouched.
 */
function preserviceSplit(positions: Record<string, PuckPosition>): Record<string, PuckPosition> {
  const out: Record<string, PuckPosition> = { ...positions };
  const vocalists = Object.entries(positions)
    .filter(([k]) => isVocalistKey(k))
    .sort(([a], [b]) => rfNum(a) - rfNum(b));

  const LEFT_X  = 200;
  const RIGHT_X = 1620;
  const Y_START = 220;
  const Y_GAP   = 140;

  let li = 0, ri = 0;
  for (const [key, pos] of vocalists) {
    const center = pos.x + 60; // half puck width
    if (center < STAGE_W / 2) out[key] = { x: LEFT_X,  y: Y_START + li++ * Y_GAP };
    else                       out[key] = { x: RIGHT_X, y: Y_START + ri++ * Y_GAP };
  }
  return out;
}

/**
 * Activate the scene for a PCO item, creating it on first use.
 * For new scenes, starting positions are copied from the default scene; items
 * under a "Pre-Service" header get the L/R split applied immediately so the
 * stage clears for non-singing segments.
 */
export async function selectPcoItem(item: {
  id:       string;
  title:    string;
  itemType: 'song' | 'header' | 'item' | 'media';
  header:   string | null;
}): Promise<void> {
  const sceneId = `pco:${item.id}`;
  const data    = await readStagePositions();

  // Scene gets created on first click (and persisted, so positions survive)
  // but the active-scene cursor stays pinned to 'default' on disk — a page
  // refresh always returns to the default home layout.
  if (!data.scenes[sceneId]) {
    const defaultPositions = { ...(data.scenes.default?.puckPositions ?? {}) };
    const isPreservice     = (item.header ?? '').toLowerCase().includes('pre-service');

    data.scenes[sceneId] = {
      id:           sceneId,
      label:        item.title,
      pcoItemId:    item.id,
      pcoItemName:  item.title,
      puckPositions: isPreservice ? preserviceSplit(defaultPositions) : defaultPositions,
    };
    await writeStagePositions(data);
  }

  const io = getIo();
  if (io) {
    io.emit('stage:scene-change', {
      sceneId,
      defaultPositions: data.scenes['default']?.puckPositions ?? {},
      scenePositions:   data.scenes[sceneId]?.puckPositions   ?? {},
    });
  }
}

// ─── Vocal templates ───────────────────────────────────────────────────────────

/**
 * Persist a vocal layout template (flat slot list, indexed by RF order).
 * Replaces any existing template under the same id.
 */
export async function saveVocalTemplate(
  templateId: string,
  slots: PuckPosition[],
): Promise<void> {
  const data = await readStagePositions();
  data.vocalTemplates = {
    ...(data.vocalTemplates ?? {}),
    [templateId]: slots,
  };
  await writeStagePositions(data);
}

// ─── Migration ─────────────────────────────────────────────────────────────────

/**
 * One-time migration from the old 'stage-plot-positions-v2' localStorage key.
 * Writes positions into the default scene only if it is currently empty.
 * Idempotent: a second call is a no-op if the default scene already has data.
 */
export async function migrateDefaultScene(
  positions: Record<string, PuckPosition>,
): Promise<void> {
  const data = await readStagePositions();
  if (Object.keys(data.scenes.default?.puckPositions ?? {}).length > 0) return;

  data.scenes.default = {
    id:    'default',
    label: 'Default Layout',
    puckPositions: positions,
  };

  await writeStagePositions(data);
}
