'use server';

import { promises as fs } from 'fs';
import path from 'path';

export interface DisplaySettings {
  name: string;
  slug: string;
  serviceCount: number;
  showSpecials: boolean;
  teams: {
    vocalists: boolean;
    rhythm: boolean;
    tech: boolean;
    safety: boolean;
    orchestra: boolean;
    additionalSeating: boolean;
  };
}

export type DisplayConfig = Record<string, DisplaySettings>;

const DISPLAYS_PATH = path.join(process.cwd(), 'displays.json');

const DEFAULT_CONFIG: DisplayConfig = {
  PRODUCTION: {
    name: 'Production Booth',
    slug: 'production',
    serviceCount: 4,
    showSpecials: true,
    teams: { vocalists: true, rhythm: true, tech: true, safety: true, orchestra: false, additionalSeating: false },
  },
  WORSHIP: {
    name: 'Worship Green Room',
    slug: 'worship',
    serviceCount: 4,
    showSpecials: true,
    teams: { vocalists: true, rhythm: true, tech: false, safety: false, orchestra: false, additionalSeating: false },
  },
  BROADCAST: {
    name: 'Broadcast Control',
    slug: 'broadcast',
    serviceCount: 2,
    showSpecials: false,
    teams: { vocalists: true, rhythm: true, tech: true, safety: true, orchestra: false, additionalSeating: false },
  },
};

export async function getDisplaySettings(): Promise<DisplayConfig> {
  try {
    const data = await fs.readFile(DISPLAYS_PATH, 'utf8');
    return JSON.parse(data) as DisplayConfig;
  } catch {
    return DEFAULT_CONFIG;
  }
}

export async function saveDisplaySettings(config: DisplayConfig): Promise<boolean> {
  try {
    await fs.writeFile(DISPLAYS_PATH, JSON.stringify(config, null, 2), 'utf-8');
    return true;
  } catch {
    return false;
  }
}
