export const dynamic = 'force-dynamic';

import { readRuntime } from '@/lib/live/runtimeStore';
import { PlansClient } from './PlansClient';

export default async function LivePlansPage() {
  const runtime = await readRuntime();
  return <PlansClient initialRuntime={runtime} />;
}
