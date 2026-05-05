import MatrixView from '@/components/matrix/MatrixView';
import { getDisplaySettings } from '@/app/actions/matrix-displays';

export default async function MatrixWorshipPage() {
  const config = await getDisplaySettings();
  const activeSettings = config['WORSHIP'];

  if (!activeSettings) {
    return <MatrixView hideControls={true} />;
  }

  return (
    <MatrixView
      initialShowTeams={activeSettings.teams}
      initialServiceCount={activeSettings.serviceCount}
      showSpecials={activeSettings.showSpecials}
      hideControls={true}
    />
  );
}
