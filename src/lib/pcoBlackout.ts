/**
 * Sunday "quiet window" for PCO API calls — CURRENTLY DISABLED.
 *
 * This used to suppress every automatic Planning Center call on Sundays from
 * 6:30 AM to 12:35 PM so that Planning Center Live could be driven from
 * Companion without this app consuming the shared rate-limit budget.
 *
 * We no longer run PCO Live on Sundays, so the normal sync schedule applies
 * every day and the window is empty (`isPcoBlackout` always returns false).
 * The gate is left in place rather than ripped out: it threads through every
 * PCO fetch path, and re-enabling it is a one-line change to BLACKOUT_ENABLED
 * if PCO Live ever comes back.
 *
 * NOTE: this never governed the Google Sheet sync — that keeps its own
 * schedule in googleSheetSync.ts and is unaffected.
 *
 * Manual syncs triggered from the Admin page run inside runManualPco(), which
 * flags the async context as manual. That still works and is still the escape
 * hatch if the window is ever re-enabled.
 */

import { AsyncLocalStorage } from 'async_hooks';

const manualStore = new AsyncLocalStorage<boolean>();

/** Master switch. Flip to true to restore the Sunday quiet window below. */
const BLACKOUT_ENABLED = false;

// Window bounds in minutes-from-midnight, local time. Only consulted when
// BLACKOUT_ENABLED is true.
const START_MIN = 6 * 60 + 30;  // 6:30 AM
const END_MIN   = 12 * 60 + 35; // 12:35 PM

export class PcoBlackoutError extends Error {
  constructor() {
    super('PCO call suppressed — Sunday quiet window (6:30 AM–12:35 PM)');
    this.name = 'PcoBlackoutError';
  }
}

/** True if `now` falls inside the Sunday quiet window. Always false while disabled. */
export function isPcoBlackout(now: Date = new Date()): boolean {
  if (!BLACKOUT_ENABLED) return false;
  if (now.getDay() !== 0) return false; // Sunday only (0 = Sunday)
  const mins = now.getHours() * 60 + now.getMinutes();
  return mins >= START_MIN && mins < END_MIN;
}

/** True when running inside a manual (admin-triggered) sync context. */
export function isManualPco(): boolean {
  return manualStore.getStore() === true;
}

/** Should an automatic PCO call be suppressed right now? */
export function shouldSuppressPco(now: Date = new Date()): boolean {
  return isPcoBlackout(now) && !isManualPco();
}

/**
 * Run `fn` in a context where PCO calls bypass the quiet window. Use for the
 * Admin "Sync now" button so a deliberate sync always works.
 */
export function runManualPco<T>(fn: () => Promise<T>): Promise<T> {
  return manualStore.run(true, fn);
}

/**
 * Backstop guard called at the bottom of every PCO fetch. Throws during the
 * quiet window unless we're in a manual context — guarantees no stray call
 * path slips through.
 */
export function assertPcoAllowed(): void {
  if (shouldSuppressPco()) throw new PcoBlackoutError();
}
