import type { Metadata } from 'next';
import ProductionMeetingClient from './ProductionMeetingClient';
import { fetchProductionMeeting } from '@/app/actions/production-meeting';
import { readUiConfig } from '@/lib/uiConfig';
import type { ProductionMeetingData } from '@/app/actions/production-meeting';

export const metadata: Metadata = {
  title: 'Production Meeting | Production Hub',
};

// The saved run sheet changes whenever someone presses SYNC, so this can't be
// baked at build time — and reading it here means the first paint already
// carries the plans instead of flashing a spinner.
export const dynamic = 'force-dynamic';

export default async function ProductionMeetingPage() {
  let initialData: ProductionMeetingData | null = null;
  let initialError: string | null = null;

  // Reads the last synced run sheet off disk — no Planning Center call. Only
  // the SYNC button in the client talks to PCO.
  try {
    initialData = await fetchProductionMeeting();
  } catch (err) {
    initialError = err instanceof Error ? err.message : 'Could not read the saved run sheet';
  }

  // Board sizing lives with the rest of the app's UI config, so the gear button
  // on the board and the /config page edit the same values.
  const uiConfig = await readUiConfig();

  return (
    <ProductionMeetingClient
      initialData={initialData}
      initialError={initialError}
      initialUiConfig={uiConfig}
    />
  );
}
