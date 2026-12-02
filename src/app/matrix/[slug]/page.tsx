import { notFound } from 'next/navigation';
import MatrixView from '@/components/matrix/MatrixView';
import { getDisplayBySlug } from '@/app/actions/matrix-displays';

/**
 * Serves every destination added from the Command Center.
 *
 * The three built-in displays keep their own page files (production, worship,
 * broadcast) — a static segment always wins over a dynamic one, so those routes
 * never reach this component.
 */

// displays.json is rewritten at runtime, and these slugs aren't even known at
// build time — always render per-request.
export const dynamic = 'force-dynamic';

export default async function MatrixSlugPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const found = await getDisplayBySlug(slug);

  if (!found) notFound();

  return (
    <MatrixView
      displayKey={found.key}
      initialShowTeams={found.display.teams}
      initialServiceCount={found.display.serviceCount}
      showSpecials={found.display.showSpecials}
      hideParkedSections={found.display.hideParkedSections}
      splitSpecials={found.display.splitSpecials}
      sizing={found.display.sizing}
      hideControls={true}
    />
  );
}
