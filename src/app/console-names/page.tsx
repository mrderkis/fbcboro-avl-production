import type { Metadata } from 'next';
import { readConsoleNames, readSavedLists } from '@/lib/consoleNames/store';
import { buildPcoStatus } from '@/lib/consoleNames/pcoStatus';
import { readUpcomingEvents } from '@/lib/consoleNames/upcoming';
import { listSummary } from '@/lib/consoleNames/model';
import ConsoleNamesClient from './ConsoleNamesClient';

export const metadata: Metadata = {
  title: 'Console Names | Production Hub',
};

// The names change whenever someone edits, imports or the hourly sync runs.
export const dynamic = 'force-dynamic';

export default async function ConsoleNamesPage() {
  // All read off disk — no PCO calls.
  const [doc, pcoStatus, upcoming, lists] = await Promise.all([
    readConsoleNames(), buildPcoStatus(), readUpcomingEvents(), readSavedLists(),
  ]);
  return <ConsoleNamesClient initial={doc} pcoStatus={pcoStatus} upcoming={upcoming} initialLists={lists.map(listSummary)} />;
}
