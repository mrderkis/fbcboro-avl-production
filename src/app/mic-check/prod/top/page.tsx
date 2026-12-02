export const dynamic = 'force-dynamic';

import { buildMicCheckData } from '../../buildCards';
import { MicCheckClient } from '../../MicCheckClient';

export default async function MicCheckProdTopPage() {
  const { cards, ipChannelToRf, nameByRf, acousticRf } = await buildMicCheckData();
  return <MicCheckClient initialCards={cards} ipChannelToRf={ipChannelToRf} initialNameByRf={nameByRf} initialAcousticRf={acousticRf} mode="prod" align="top" />;
}
