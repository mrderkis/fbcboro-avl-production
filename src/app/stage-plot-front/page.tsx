import type { Metadata } from 'next';
import { StagePlot } from '@/components/stage-plot/StagePlot';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Stage Plot — Front | Production Hub',
};

export default function StagePlotFrontPage() {
  return (
    <StagePlot
      stageImage="/stage-bg.jpg"
      fullscreen={true}
      initialReversed={true}
    />
  );
}
