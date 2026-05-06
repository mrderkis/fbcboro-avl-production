import type { Metadata } from 'next';
import { StagePlot } from '@/components/stage-plot/StagePlot';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Stage Plot — Back | Production Hub',
};

export default function StagePlotBackPage() {
  return (
    <StagePlot
      stageImage="http://192.168.9.217:8000/stream"
      backgroundIsStream
      backgroundRotateDeg={180}
      fullscreen={true}
      initialReversed={false}
    />
  );
}
