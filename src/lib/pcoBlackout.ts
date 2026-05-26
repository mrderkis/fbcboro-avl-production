/**
 * Sunday "quiet window" for PCO API calls.
 *
 * From 6:30 AM to 12:35 PM on Sundays (server local time — America/New_York),
 * the app suppresses ALL automatic Planning Center API calls so that Planning
 * Center Live can be driven from Companion without this app consuming the
 * shared rate-limit budget.
 *
 * Manual syncs triggered from the Admin page bypass the window — they run
 * inside runManualPco(), which flags the async context as manual so the gate
 * lets their calls through.
 */

import { AsyncLocalStorage } from 'async_hooks';

const manualStore = new AsyncLocalStorage<boolean>();

// Window bounds in minutes-from-midnight, local time.
const START_MIN = 6 * 60 + 30;  // 6:30 AM
const END_MIN   = 12 * 60 + 35; // 12:35 PM

export class PcoBlackoutError extends Error {
  constructor() {
    super('PCO call suppressed — Sunday quiet window (6:30 AM–12:35 PM)');
    this.name = 'PcoBlackoutError';
  }
}

/** True if `now` falls inside the Sunday quiet window. */
export function isPcoBlackout(now: Date = new Date()): boolean {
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
