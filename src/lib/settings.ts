import { readFile, writeFile, mkdir } from 'fs/promises';
import path from 'path';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface ReceiverConfig {
  ip: string;
  label: string;
}

export interface AppSettings {
  pcoAppId: string;
  pcoSecret: string;
  serviceTypeId: string;
  receivers: ReceiverConfig[];
  monitor1RfKeys: string[];
  monitor2RfKeys: string[];
}

// ─── Defaults ──────────────────────────────────────────────────────────────────

export const DEFAULT_SETTINGS: AppSettings = {
  pcoAppId:       '',
  pcoSecret:      '',
  serviceTypeId:  '22562',
  receivers:      [],
  monitor1RfKeys: ['RF1','RF2','RF3','RF4','RF5','RF6','RF7','RF8'],
  monitor2RfKeys: ['RF9','RF10','RF11','RF12','RF13','RF14','RF15','RF16'],
};

const SETTINGS_PATH = path.join(process.cwd(), 'src', 'data', 'settings.json');

// ─── I/O ────────────────────────────────────────────────────────────────────────

export async function readSettings(): Promise<AppSettings> {
  try {
    const raw = await readFile(SETTINGS_PATH, 'utf-8');
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<AppSettings>) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function writeSettings(data: AppSettings): Promise<void> {
  await mkdir(path.dirname(SETTINGS_PATH), { recursive: true });
  await writeFile(SETTINGS_PATH, JSON.stringify(data, null, 2), 'utf-8');
}
