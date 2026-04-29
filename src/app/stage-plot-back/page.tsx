import type { Metadata } from 'next';
import { StagePlot } from '@/components/stage-plot/StagePlot';

export const metadata: Metadata = {
  title: 'Stage Plot — Back | Production Hub',
};

export default function StagePlotBackPage() {
  return (
    <StagePlot
      stageImage="/stage-bg.jpg"
      fullscreen={true}
      initialReversed={false}
    />
  );
}
