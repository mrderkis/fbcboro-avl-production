/**
 * Parked sections in the Choir / Specials column.
 *
 * Client-safe and pure — no `fs`, no network — so MatrixView can import it
 * directly and the rule can be exercised in isolation.
 *
 * The Choir Rehearsal plan uses headers to park material that isn't for the
 * coming week: songs being learned for later dates, songs under consideration,
 * and the Christmas set. Those sections are most of the plan's length, and on a
 * booth display they push the column past the bottom of the screen. Hiding them
 * leaves the part of the plan that is actually about this week.
 *
 * Matching is case-insensitive and by substring, so "Christmas 2026",
 * "For Consideration:" and "FUTURE WEEKS" all match without needing the header
 * text in PCO to stay frozen. Add a name here to park another section.
 */

export const PARKED_SECTION_NAMES = [
  'future weeks',
  'for consideration',
  'christmas',
] as const;

/** True when this header title names a section that should be hidden. */
export function isParkedSectionHeader(title: string | undefined): boolean {
  const t = (title || '').toLowerCase().trim();
  if (!t) return false;
  return PARKED_SECTION_NAMES.some((name) => t.includes(name));
}

/**
 * Drop every parked section — the header and every item beneath it, up to the
 * next header — from a specials plan's item list.
 *
 * Items appearing before any header are always kept: an untitled run of songs
 * at the top of the plan is this week's material, not parked material.
 */
export function stripParkedSections<T extends { title?: string; type?: string }>(
  items: T[],
): T[] {
  const out: T[] = [];
  let skipping = false;

  for (const item of items) {
    if (item?.type === 'header') {
      // Every header decides afresh whether what follows is parked, so a normal
      // section after a parked one comes back into view.
      skipping = isParkedSectionHeader(item.title);
      if (skipping) continue;
    }
    if (!skipping) out.push(item);
  }

  return out;
}

// ─── Two-column split ─────────────────────────────────────────────────────────

/**
 * Specials that get a column to themselves when the two-column layout is on.
 *
 * Keyed by PCO service-type id (the `id` on a SpecialPlan), so reordering
 * SPECIAL_SERVICES in actions/matrix.ts cannot silently change which card is
 * promoted. Choir Rehearsal is the long one — it carries the parked sections
 * and runs several times the length of the others — so it gets its own column
 * and the remaining choirs share the second.
 */
export const PRIMARY_SPECIAL_IDS: readonly number[] = [
  415926, // Choir Rehearsal
];

/**
 * Split specials into the primary column and the shared one.
 *
 * Falls back to "first card alone, rest together" if none of the ids match —
 * a service-type id changing in PCO should reshuffle the layout, not collapse
 * one column to empty.
 */
export function splitSpecialPlans<T extends { id: number }>(
  plans: T[],
): { primary: T[]; secondary: T[] } {
  const primary = plans.filter((p) => PRIMARY_SPECIAL_IDS.includes(p.id));
  const secondary = plans.filter((p) => !PRIMARY_SPECIAL_IDS.includes(p.id));

  if (!primary.length) {
    return { primary: plans.slice(0, 1), secondary: plans.slice(1) };
  }
  return { primary, secondary };
}
