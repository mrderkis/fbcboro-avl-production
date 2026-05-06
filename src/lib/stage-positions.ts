/**
 * Stage position types and file IO utilities. Server-only — imports Node fs.
 *
 * Data model:
 *   scenes       — named snapshots of puck coordinates, keyed by scene ID.
 *                  The 'default' scene is the base layout; PCO-linked scenes
 *                  are keyed as 'pco:{itemId}'.
 *   stageAssets  — global set pieces (drums, piano, wedges) placed on the stage.
 *                  These are per-installation, not per-scene.
 *   activeSceneId — server-side cursor; updated by setActiveScene action and
 *                   read on every page load to prime the canvas.
 */

import { readFile, writeFile } from 'fs/promises';
import path from 'path';

// ─── Types ─────────────────────────────────────────────────────────────────────

export type AssetType =
  | 'drums'
  | 'piano'
  | 'keyboard'
  | 'wedge'
  | 'guitar-amp'
  | 'bass-amp'
  | 'music-stand'
  | 'podium'
  | 'chair';

export interface PuckPosition { x: number; y: number; }

export interface Scene {
  id: string;
  label: string;
  /** PCO plan item ID — absent on the 'default' scene. */
  pcoItemId?: string;
  /** Display name from PCO, stored for the scene-picker UI. */
  pcoItemName?: string;
  /**
   * Keys are PCO position names (e.g. "Lead Vocal", "Drums") — the same
   * stable key used by StagePlotCanvas to persist positions week-to-week.
   */
  puckPositions: Record<string, PuckPosition>;
}

export interface StageAsset {
  /** Stable unique ID — use a short nanoid() on creation. */
  id: string;
  type: AssetType;
  /** User-editable label shown on the canvas (e.g. "Pastor's Wedge"). */
  label: string;
  x: number;
  y: number;
  /** Degrees, 0–360. */
  rotation: number;
  /** 1.0 = default render size. */
  scale: number;
}

export interface StagePositions {
  /** Schema version. Current: 2. */
  version: number;
  /** The currently active scene ID. 'default' if no scene is live. */
  activeSceneId: string;
  scenes: Record<string, Scene>;
  stageAssets: StageAsset[];
  /**
   * Reusable vocal layout templates keyed by template id (e.g. '5front').
   * Each value is a flat list of slot coordinates filled in RF-number order
   * when applied. Saved by the "Save N" buttons in the admin canvas.
   */
  vocalTemplates?: Record<string, PuckPosition[]>;
}

// ─── Constants ─────────────────────────────────────────────────────────────────

const STAGE_POSITIONS_PATH = path.join(
  process.cwd(),
  'src',
  'data',
  'stage-positions.json',
);

const DEFAULT_STAGE_POSITIONS: StagePositions = {
  version: 2,
  activeSceneId: 'default',
  scenes: {
    default: {
      id: 'default',
      label: 'Default Layout',
      puckPositions: {},
    },
  },
  stageAssets: [],
};

// ─── IO ────────────────────────────────────────────────────────────────────────

export async function readStagePositions(): Promise<StagePositions> {
  try {
    const raw    = await readFile(STAGE_POSITIONS_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StagePositions>;

    // Guarantee the default scene always exists after a read.
    if (!parsed.scenes?.['default']) {
      parsed.scenes = {
        default: { id: 'default', label: 'Default Layout', puckPositions: {} },
        ...(parsed.scenes ?? {}),
      };
    }

    return parsed as StagePositions;
  } catch {
    return structuredClone(DEFAULT_STAGE_POSITIONS);
  }
}

export async function writeStagePositions(data: StagePositions): Promise<void> {
  await writeFile(
    STAGE_POSITIONS_PATH,
    JSON.stringify(data, null, 2),
    'utf-8',
  );
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Merge default scene positions ← active scene positions.
 * Active scene wins on any key conflict; default fills the rest.
 * Returns a flat Record<positionName, PuckPosition>.
 */
export function resolveScenePositions(
  data: StagePositions,
  sceneId: string,
): Record<string, PuckPosition> {
  const defaultPos = data.scenes['default']?.puckPositions ?? {};
  const activePos  = data.scenes[sceneId]?.puckPositions   ?? {};
  return { ...defaultPos, ...activePos };
}
