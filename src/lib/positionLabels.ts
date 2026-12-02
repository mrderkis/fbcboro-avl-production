/**
 * Short forms for PCO position names.
 *
 * PCO position names are written for the person filling the slot ("RF10 - 8:15
 * BGV - ALTO", "BASS GUITAR"), which is far too long for a roster pill. These
 * are the tokens the Matrix has always used, lifted out of MatrixView so the
 * production-meeting board labels people the same way rather than growing a
 * second vocabulary for the same slots.
 */

export const POSITION_ALIASES: Record<string, string> = {
  'DRUMS': 'DRM',
  'BASS GUITAR': 'BASS',
  'ACOUSTIC': 'AG',
  'PIANO': 'PNO',
  'DIRECTOR': 'DIR',
  'PTZ OP': 'PTZ',
  'CAM 3': 'C3',
  'CAM 4': 'C4',
};

/**
 * Squeeze a PCO position name down to a slot-sized token.
 * Leans on POSITION_ALIASES so the short forms read the same as the roster slot
 * labels, and falls back to initials for positions we don't alias (orchestra,
 * seating, anything new PCO grows).
 */
export function abbreviatePosition(raw: string): string {
  const p = (raw || '').toUpperCase().trim();
  if (!p) return '';
  // Vocalists and safety carry their slot up front: "RF10 - 8:15 BGV - ALTO" → "RF10"
  const slot = p.match(/RF\d+|S\d+/)?.[0];
  if (slot) return slot;
  const alias = POSITION_ALIASES[p];
  if (alias) return alias;
  const words = p.split(/[\s/-]+/).filter(Boolean);
  return words.length > 1
    ? words.map((w) => w[0]).join('').slice(0, 4)
    : p.slice(0, 4);
}

/**
 * The same token, but with the vocalist RF slots banded by what that slot
 * actually is on this stage:
 *
 *   RF1–RF4    frontline      → "RF1"
 *   RF5–RF9    background     → "RF5-BG"
 *   RF10+      the 8:15 choir → "RF10-815"
 *
 * The bands are a property of how this church numbers its roster, not something
 * PCO tells us, so they live here as plain numbers — move a boundary by editing
 * the two comparisons below. Everything that isn't an RF slot falls through to
 * the Matrix's own shorthand.
 */
export function slotLabel(raw: string): string {
  const p = (raw || '').toUpperCase().trim();
  const rf = p.match(/\bRF(\d+)\b/);
  if (!rf) return abbreviatePosition(p);

  const n = parseInt(rf[1], 10);
  if (n <= 4) return `RF${n}`;
  if (n <= 9) return `RF${n}-BG`;
  return `RF${n}-815`;
}
