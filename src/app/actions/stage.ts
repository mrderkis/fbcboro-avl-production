'use server';

import {
  readStagePositions,
  writeStagePositions,
  type StageAsset,
  type PuckPosition,
  type Scene,
} from '@/lib/stage-positions';
import { getIo } from '@/lib/io-singleton';
import { revalidatePath } from 'next/cache';

// ─── Read ──────────────────────────────────────────────────────────────────────

export async function getStagePositions() {
  return readStagePositions();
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
}

/**
 * Switch the active scene, persist the change, and push a real-time
 * 'stage:scene-change' event to all connected browsers so canvases animate.
 *
 * The event payload includes merged positions (default ← new scene) so clients
 * can animate without an extra round-trip.
 */
export async function setActiveScene(sceneId: string): Promise<void> {
  const data = await readStagePositions();
  if (data.activeSceneId === sceneId) return;

  data.activeSceneId = sceneId;
  await writeStagePositions(data);

  const io = getIo();
  if (io) {
    io.emit('stage:scene-change', {
      sceneId,
      defaultPositions: data.scenes['default']?.puckPositions ?? {},
      scenePositions:   data.scenes[sceneId]?.puckPositions   ?? {},
    });
  }

  revalidatePath('/stage-plot');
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
 * Replace the full stageAssets array. Called after any asset add/move/delete.
 */
export async function updateAssets(assets: StageAsset[]): Promise<void> {
  const data    = await readStagePositions();
  data.stageAssets = assets;
  await writeStagePositions(data);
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
