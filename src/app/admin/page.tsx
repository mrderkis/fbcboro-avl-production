import { readFile } from 'fs/promises';
import path from 'path';
import { readSettings } from '@/lib/settings';
import type { DataPool } from '@/lib/pco';
import { AdminClient } from './AdminClient';

const DATA_POOL_PATH = path.join(process.cwd(), 'src', 'data', 'data-pool.json');

export default async function AdminPage() {
  const [settings, lastSynced] = await Promise.all([
    readSettings(),
    readFile(DATA_POOL_PATH, 'utf-8')
      .then(raw => (JSON.parse(raw) as Partial<DataPool>).lastSynced ?? '')
      .catch(() => ''),
  ]);

  return <AdminClient initial={settings} lastSynced={lastSynced} />;
}
