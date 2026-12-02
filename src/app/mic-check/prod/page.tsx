export const dynamic = 'force-dynamic';

import { buildMicCheckData } from '../buildCards';
import { MicCheckClient } from '../MicCheckClient';

export default async function MicCheckProdPage() {
  const { cards, ipChannelToRf, nameByRf, acousticRf } = await buildMicCheckData();
  // Producer mode: persistent board showing all 16 mics in canonical order.
  return <MicCheckClient initialCards={cards} ipChannelToRf={ipChannelToRf} initialNameByRf={nameByRf} initialAcousticRf={acousticRf} mode="prod" />;
}
