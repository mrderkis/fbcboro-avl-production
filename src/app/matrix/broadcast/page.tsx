import MatrixView from '@/components/matrix/MatrixView';
import { getDisplaySettings } from '@/app/actions/matrix-displays';

export default async function MatrixBroadcastPage() {
  const config = await getDisplaySettings();
  const activeSettings = config['BROADCAST'];

  if (!activeSettings) {
    return <MatrixView hideControls={true} isBroadcast={true} />;
  }

  return (
    <MatrixView
      initialShowTeams={activeSettings.teams}
      initialServiceCount={activeSettings.serviceCount}
      showSpecials={activeSettings.showSpecials}
      hideControls={true}
      isBroadcast={true}
    />
  );
}
