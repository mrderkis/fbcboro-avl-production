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

/**
 * A placed stage object (drum kit, wedge monitor, etc.). The image is sourced
 * by filename from /public/stage-objects/ — drop a new SVG/PNG in there and
 * it becomes available in the canvas palette.
 */
export interface StageAsset {
  /** Stable unique ID — short random string assigned on creation. */
  id: string;
  /** Filename inside /public/stage-objects/ (e.g. "drum-kit.svg"). */
  imageFile: string;
  /** Top-left position in stage space (1920×1080). */
  x: number;
  y: number;
  /** Render size in stage-space pixels. */
  width:  number;
  height: number;
}

/**
 * A free-form text label dropped on the stage. Same drag/resize/delete UX as
 * stage assets but with inline-editable text and per-label styling.
 */
export interface StageTextLabel {
  id:        string;
  text:      string;
  x:         number;
  y:         number;
  width:     number;
  height:    number;
  /** Stage-space pixels (e.g. 32). */
  fontSize:  number;
  /** CSS color string for the font, e.g. "#ffffff". */
  fontColor: string;
  /** Whether to render a background fill behind the text. */
  bgEnabled: boolean;
  /** CSS color string for the background fill. */
  bgColor:   string;
  /** Background opacity 0–1. Ignored when bgEnabled is false. */
  bgOpacity: number;
}

export interface StagePositions {
  /** Schema version. Current: 2. */
  version: number;
  /** The currently active scene ID. 'default' if no scene is live. */
  activeSceneId: string;
  scenes: Record<string, Scene>;
  stageAssets: StageAsset[];
  /** Free-form text labels placed on the stage (admin-managed). */
  stageTextLabels?: StageTextLabel[];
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

// ─── Stage objects (palette) ───────────────────────────────────────────────────

const STAGE_OBJECTS_DIR = path.join(process.cwd(), 'public', 'stage-objects');

export interface StageObjectChoice {
  filename: string;   // e.g. "drum-kit.svg"
  label:    string;   // pretty name derived from filename
  url:      string;   // public URL for the image
}

/**
 * Scan /public/stage-objects/ and return the available objects users can drop
 * onto the stage. Pretty label is derived from the filename (kebab → Title Case).
 */
export async function listStageObjects(): Promise<StageObjectChoice[]> {
  try {
    const { readdir } = await import('fs/promises');
    const entries = await readdir(STAGE_OBJECTS_DIR, { withFileTypes: true });
    const out: StageObjectChoice[] = [];
    for (const e of entries) {
      if (!e.isFile() || e.name.startsWith('.')) continue;
      if (!/\.(svg|png|jpe?g|webp)$/i.test(e.name)) continue;
      const base  = e.name.replace(/\.[^.]+$/, '');
      const label = base
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase());
      out.push({
        filename: e.name,
        label,
        url:      `/stage-objects/${encodeURIComponent(e.name)}`,
      });
    }
    out.sort((a, b) => a.label.localeCompare(b.label));
    return out;
  } catch {
    return [];
  }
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
