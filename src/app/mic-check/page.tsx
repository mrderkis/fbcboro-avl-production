export const dynamic = 'force-dynamic';

import { buildMicCheckData } from './buildCards';
import { MicCheckClient } from './MicCheckClient';

export default async function MicCheckPage() {
  const { cards, ipChannelToRf, nameByRf, acousticRf } = await buildMicCheckData();
  // Overlay mode: transparent, only muted mics pop up — for the stage display.
  return <MicCheckClient initialCards={cards} ipChannelToRf={ipChannelToRf} initialNameByRf={nameByRf} initialAcousticRf={acousticRf} mode="overlay" />;
}
