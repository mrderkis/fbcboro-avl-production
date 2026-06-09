export const dynamic = 'force-dynamic';

import { buildMicCheckData } from '../../buildCards';
import { MicCheckClient } from '../../MicCheckClient';

export default async function MicCheckProdTopPage() {
  const { cards, ipChannelToRf } = await buildMicCheckData();
  return <MicCheckClient initialCards={cards} ipChannelToRf={ipChannelToRf} mode="prod" align="top" />;
}
