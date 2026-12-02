import MatrixView from '@/components/matrix/MatrixView';
import { getDisplaySettings } from '@/app/actions/matrix-displays';

// displays.json is rewritten at runtime by the Command Center, so this route has
// to read it per-request. Without this it prerenders at build time and Command
// Center edits never reach the screen until the next `next build`.
export const dynamic = 'force-dynamic';

export default async function MatrixProductionPage() {
  const config = await getDisplaySettings();
  const activeSettings = config['PRODUCTION'];

  if (!activeSettings) {
    return <MatrixView hideControls={true} />;
  }

  return (
    <MatrixView
      displayKey="PRODUCTION"
      initialShowTeams={activeSettings.teams}
      initialServiceCount={activeSettings.serviceCount}
      showSpecials={activeSettings.showSpecials}
      hideParkedSections={activeSettings.hideParkedSections}
      splitSpecials={activeSettings.splitSpecials}
      sizing={activeSettings.sizing}
      hideControls={true}
    />
  );
}
