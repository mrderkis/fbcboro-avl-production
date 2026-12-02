import MatrixView from '@/components/matrix/MatrixView';
import { getDisplaySettings } from '@/app/actions/matrix-displays';

// displays.json is rewritten at runtime by the Command Center, so this route has
// to read it per-request. Without this it prerenders at build time and Command
// Center edits never reach the screen until the next `next build`.
export const dynamic = 'force-dynamic';

export default async function MatrixBroadcastPage() {
  const config = await getDisplaySettings();
  const activeSettings = config['BROADCAST'];

  if (!activeSettings) {
    return <MatrixView hideControls={true} isBroadcast={true} />;
  }

  return (
    <MatrixView
      displayKey="BROADCAST"
      initialShowTeams={activeSettings.teams}
      initialServiceCount={activeSettings.serviceCount}
      showSpecials={activeSettings.showSpecials}
      hideParkedSections={activeSettings.hideParkedSections}
      splitSpecials={activeSettings.splitSpecials}
      sizing={activeSettings.sizing}
      hideControls={true}
      isBroadcast={true}
    />
  );
}
