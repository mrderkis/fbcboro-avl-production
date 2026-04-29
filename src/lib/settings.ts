import { readFile, writeFile, mkdir } from 'fs/promises';
import path from 'path';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface ReceiverConfig {
  ip: string;
  label: string;
  /** Optional custom names for ch1 and ch2. Defaults to RF(2n-1)/RF(2n). */
  channelNames?: [string, string];
  /** Operating frequency for each channel in MHz (e.g. 470.125). Shown on monitor cards. */
  channelFrequencies?: [number | null, number | null];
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
  monitor2RfKeys: ['RF9','RF10','RF11','RF12','MC1','MC2','MC3','ACOUSTIC'],
};

// ─── Channel map builder ───────────────────────────────────────────────────────

/**
 * Builds the ip:channel → rfKey map used everywhere.
 * If RECEIVER_IPS env var is set it drives the IP order; channelNames from
 * settings.receivers override the auto-generated RF1/RF2... names.
 */
export function buildChannelMap(
  settings: AppSettings,
  overrideIps?: string,
): Record<string, string> {
  const ipList = (overrideIps ?? settings.receivers.map(r => r.ip).join(','))
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const configByIp = new Map(settings.receivers.map(r => [r.ip, r]));
  const map: Record<string, string> = {};

  ipList.forEach((ip, idx) => {
    const base = idx * 2 + 1;
    const cfg  = configByIp.get(ip);
    map[`${ip}:1`] = cfg?.channelNames?.[0] ?? `RF${base}`;
    map[`${ip}:2`] = cfg?.channelNames?.[1] ?? `RF${base + 1}`;
  });

  return map;
}

/** Builds the rfKey → frequency (MHz) map for display on monitor cards. */
export function buildFrequencyMap(
  settings: AppSettings,
  overrideIps?: string,
): Record<string, number | null> {
  const ipList = (overrideIps ?? settings.receivers.map(r => r.ip).join(','))
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const configByIp = new Map(settings.receivers.map(r => [r.ip, r]));
  const map: Record<string, number | null> = {};

  ipList.forEach((ip, idx) => {
    const base = idx * 2 + 1;
    const cfg  = configByIp.get(ip);
    map[cfg?.channelNames?.[0] ?? `RF${base}`]     = cfg?.channelFrequencies?.[0] ?? null;
    map[cfg?.channelNames?.[1] ?? `RF${base + 1}`] = cfg?.channelFrequencies?.[1] ?? null;
  });

  return map;
}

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
