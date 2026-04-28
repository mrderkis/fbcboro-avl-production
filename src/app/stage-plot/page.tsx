import type { Metadata } from 'next';
import { StagePlot } from '@/components/stage-plot/StagePlot';

export const metadata: Metadata = {
  title: 'Stage Plot | Production Hub',
};

export default function StagePlotPage() {
  return (
    <div className="flex-1 bg-black p-0 m-0">
      <StagePlot stageImage="/stage-bg.jpg" />
    </div>
  );
}
