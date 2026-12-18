/**
 * Monitor card layout config — affects /monitor1 and /monitor2.
 *
 * The display canvas is 1920×1080 stage-space pixels; cards are positioned in
 * that coordinate system and the whole canvas scales to fit the actual TV at
 * runtime. Card *height* is fixed (1075 px). Only the horizontal sizing is
 * adjustable here.
 *
 * Everything inside the card scales in proportion to `cardWidthPx`:
 *   - the round battery/signal ring (square element, shrinks uniformly)
 *   - the sparkline width
 *   - side paddings and text max-width inside the ring
 *   - horizontal spacing between cards
 *
 * The singer photo always fills the full card width (`object-fit: cover`),
 * regardless of `cardWidthPx`.
 */
export const monitorLayout = {
  /**
   * Width of each card in stage-space pixels.
   *
   *   235 → original design size
   *   223 → 5 % narrower (about right for slightly tighter TVs)
   *
   * Range: keep it ≳ 180 so the ring and sparkline still have room.
   */
  cardWidthPx: 187,

  /**
   * Which receiver/channel goes in each card slot, in display order.
   *
   * Slot syntax: `R<n>.<c>`
   *   n = 1-based receiver index (1 = first IP in settings.json → receivers)
   *   c = channel, 1 or 2
   *
   * Receivers in settings.json today (matches default mapping):
   *   R1 = 192.168.121.11   R5 = 192.168.121.15
   *   R2 = 192.168.121.12   R6 = 192.168.121.16
   *   R3 = 192.168.121.13   R7 = 192.168.121.17  (channels named MC1 / MC2)
   *   R4 = 192.168.121.14   R8 = 192.168.121.18  (channels named MC3 / ACOUSTIC)
   *
   * You can also drop raw keys ('RF1', 'MC1', 'ACOUSTIC') directly into the
   * array if you prefer those over the R<n>.<c> shorthand. Empty string '' to
   * leave a slot blank.
   *
   * 'OPEN' reserves an empty spot. Put it just before ACOUSTIC: when the
   * acoustic player also sings, their vocal mic moves into it (and the spot it
   * came from shows as a dashed placeholder); otherwise it stays blank.
   *
   * Cards render left-to-right in the order they appear here, anchored at the
   * left edge of the canvas. The length of the array IS the card count.
   */
  monitor1Slots: ['R1.1', 'R1.2', 'R2.1', 'R2.2', 'R3.1', 'R3.2', 'R4.1', 'R4.2', 'R5.1', 'R5.2'],
  // RF12 (R6.2) is left off so MC1–MC3 sit together right after RF11, with the
  // OPEN spot for the acoustic player's vocal mic before ACOUSTIC.
  monitor2Slots: ['R6.1', 'R7.1', 'R7.2', 'R8.1', 'OPEN', 'R8.2'],
};

/**
 * Resolve a slot string ('R3.2' or 'RF6' or '') to the rfKey used by card
 * lookup. Returns null if the slot can't be resolved (receiver missing,
 * syntax invalid, or intentionally blank).
 */
export function resolveSlot(
  slot: string,
  receiverIps: string[],
  ipChannelToRf: Record<string, string>,
): string | null {
  if (!slot) return null;
  const m = /^R(\d+)\.([12])$/i.exec(slot);
  if (!m) return slot; // already a raw RF/named key — pass through
  const rxIdx = parseInt(m[1]!, 10) - 1;
  const ch    = parseInt(m[2]!, 10);
  const ip    = receiverIps[rxIdx];
  if (!ip) return null;
  return ipChannelToRf[`${ip}:${ch}`] ?? null;
}

/**
 * Internal: ratio between the configured width and the original 235-px design.
 * Use this to scale any other width-related pixel value (paddings, ring size,
 * sparkline width, etc.) so the card stays visually proportional.
 */
export const CARD_SCALE = monitorLayout.cardWidthPx / 235;

/** Round helper for scaled pixel values. */
export function px(v: number): number {
  return Math.round(v * CARD_SCALE);
}

/**
 * The two monitors' slot lists resolved to rfKeys, in display order, with blank
 * and unresolvable slots dropped.
 *
 * Both monitors need BOTH lists: the acoustic-adjacency layout treats monitor1 +
 * monitor2 as one continuous board, so a vocalist who is also on acoustic has
 * their mic moved from monitor1 into the slot before ACOUSTIC on monitor2.
 */
export function resolveBoardSlots(
  receiverIps: string[],
  ipChannelToRf: Record<string, string>,
): { monitor1: string[]; monitor2: string[] } {
  const resolve = (slots: string[]) =>
    slots
      .map(slot => resolveSlot(slot, receiverIps, ipChannelToRf))
      .filter((k): k is string => k !== null);
  return {
    monitor1: resolve(monitorLayout.monitor1Slots),
    monitor2: resolve(monitorLayout.monitor2Slots),
  };
}
