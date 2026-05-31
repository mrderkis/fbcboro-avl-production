import { readFile, writeFile, mkdir } from 'fs/promises';
import path from 'path';
import {
  DEFAULT_UI_CONFIG,
  type UiConfig,
  type UiConfigSection,
} from '@/config/uiDefaults';

const UI_CONFIG_PATH = path.join(process.cwd(), 'src', 'data', 'ui-config.json');

/**
 * Deep-merge a partial (saved overrides) onto the defaults. Plain objects are
 * merged recursively; everything else (numbers, arrays, the free-form
 * cardOverrides map) is replaced wholesale. This keeps the config forward-
 * compatible: any field missing from the saved file falls back to its default.
 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return (patch === undefined ? base : (patch as T));
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    out[key] = key in base ? deepMerge((base as Record<string, unknown>)[key], val) : val;
  }
  return out as T;
}

/** Read the merged config: defaults with any saved overrides applied. */
export async function readUiConfig(): Promise<UiConfig> {
  try {
    const raw = await readFile(UI_CONFIG_PATH, 'utf-8');
    return deepMerge(DEFAULT_UI_CONFIG, JSON.parse(raw));
  } catch {
    return structuredClone(DEFAULT_UI_CONFIG);
  }
}

/** Persist the full config object to disk. */
export async function writeUiConfig(data: UiConfig): Promise<void> {
  await mkdir(path.dirname(UI_CONFIG_PATH), { recursive: true });
  await writeFile(UI_CONFIG_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Reset one section (or all sections) back to its compiled-in default and
 * persist. Returns the resulting full config.
 */
export async function resetUiConfigSection(
  section: UiConfigSection | 'all',
): Promise<UiConfig> {
  const current = await readUiConfig();
  const next: UiConfig =
    section === 'all'
      ? structuredClone(DEFAULT_UI_CONFIG)
      : { ...current, [section]: structuredClone(DEFAULT_UI_CONFIG[section]) };
  await writeUiConfig(next);
  return next;
}
