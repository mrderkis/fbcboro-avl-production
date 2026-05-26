/**
 * Global PCO request gate, shared across every PCO client in the app
 * (src/lib/pco.ts and src/app/actions/matrix.ts).
 *
 * PCO rate-limits on bursts as well as per-minute volume. The matrix path in
 * particular fires parallel requests via Promise.all, which can dump 6–10
 * simultaneous calls at PCO in one tick. This gate caps the number of
 * in-flight PCO HTTP requests so those bursts drain as a steady trickle
 * instead of a spike, without meaningfully slowing normal operation (our
 * steady-state volume is only a handful of calls per sync).
 *
 * Single-threaded Node — no locking needed; the counter + queue are safe.
 */

const MAX_CONCURRENT = 3;

let active = 0;
const queue: Array<() => void> = [];

function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active++;
    return Promise.resolve();
  }
  return new Promise<void>(resolve => queue.push(resolve));
}

function release(): void {
  active--;
  const next = queue.shift();
  if (next) {
    active++;     // hand the freed slot straight to the next waiter
    next();
  }
}

/** Run `fn` while holding one of the limited PCO request slots. */
export async function withPcoSlot<T>(fn: () => Promise<T>): Promise<T> {
  await acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}
