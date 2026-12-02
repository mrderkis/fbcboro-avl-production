/**
 * Filesystem layer for matrix display destinations.
 *
 * SERVER ONLY — imports `fs`. The shape, defaults and pure helpers live in
 * config/matrixDisplays.ts, which is what client components import.
 *
 * Mirrors lib/uiConfig.ts.
 */
import { promises as fs } from 'fs';
import path from 'path';
import {
  DEFAULT_CONFIG,
  normalizeDisplayConfig,
  type DisplayConfig,
} from '@/config/matrixDisplays';

const DISPLAYS_PATH = path.join(process.cwd(), 'displays.json');

/** Read the current config, normalized. Falls back to defaults if unreadable. */
export async function readDisplayConfig(): Promise<DisplayConfig> {
  try {
    const raw = await fs.readFile(DISPLAYS_PATH, 'utf-8');
    return normalizeDisplayConfig(JSON.parse(raw));
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

/** Normalize, persist, and return exactly what was written. */
export async function writeDisplayConfig(raw: unknown): Promise<DisplayConfig> {
  const config = normalizeDisplayConfig(raw);
  await fs.writeFile(DISPLAYS_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
  return config;
}
