import type { DataPoolMember } from '@/lib/pco';

/**
 * Acoustic-adjacency layout for the producer board.
 *
 * When a vocalist is ALSO playing acoustic, their handheld/beltpack should sit
 * in the slot directly next to the ACOUSTIC card so the two mics belonging to
 * the same person read as a pair. Nothing else shifts: the mic moves into that
 * neighbouring slot, and the slot it left becomes an empty placeholder.
 *
 * Pure + client-safe (no fs) so the server render and the 30s client refresh
 * share one implementation.
 */

/** One position on the board: a real mic card, or the slot a mic moved out of. */
export type MicSlot =
  | { kind: 'card';        rfKey: string }
  /** Vacated slot — rfKey is the key that used to live here (e.g. 'RF2'). */
  | { kind: 'placeholder'; rfKey: string; movedTo: string };

const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * A name that is an actual person — not blank, not "NA", and not a mic label.
 * The RF_IEM sheet fills un-scheduled MC/RF rows with labels like "MC2" or
 * "MC3"; counting those as "in use" blocked the acoustic swap every week.
 */
export function isRealPerson(name: string | undefined): boolean {
  const n = norm(name);
  return !!n && !/^(n\/?a|(rf|mc)\s*\d+|aco(ustic)?|ag\d*)$/.test(n);
}

/** First-name match — "HARLEY" (sheet) ≡ "Harley McCumber" (PCO). */
export function sameFirstName(a: string | undefined, b: string | undefined): boolean {
  const f = (s?: string) => norm(s).replace(/_/g, ' ').split(' ')[0] ?? '';
  return !!f(a) && f(a) === f(b);
}

/**
 * The vocal mic to pair with ACOUSTIC, given the PCO pairing (personId match)
 * and the board's effective rfKey → name map (PCO + RF_IEM sheet overrides).
 * Only pairs when it's the SAME person on both:
 *   - PCO pairing holds only if the sheet hasn't put someone else on that mic
 *     or on ACOUSTIC (and the mic isn't vacated);
 *   - with no PCO pairing, a sheet ACO name matching exactly one RF mic's name
 *     pairs them (people the sheet adds that PCO doesn't know about).
 */
export function resolveAcousticRf(pcoRf: string | null, nameByRf: Record<string, string>): string | null {
  const aco = isRealPerson(nameByRf['ACOUSTIC']) ? nameByRf['ACOUSTIC'] : undefined;
  if (pcoRf) {
    const vocal = nameByRf[pcoRf];
    if (!isRealPerson(vocal)) return null;            // vacated / blank
    if (aco && !sameFirstName(aco, vocal)) return null; // sheet: someone else on acoustic
    return pcoRf;
  }
  if (!aco) return null;
  const hits = Object.keys(nameByRf).filter(k => /^RF\d+$/i.test(k) && sameFirstName(nameByRf[k], aco));
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * The RF key of the person who is scheduled on acoustic AND carries a vocal mic
 * — 'RF2' for a Harley who is RF2 in Vocalists and Acoustic in Band. Matching is
 * by PCO personId (the two rows are separate team-member records for the same
 * person); full name is the fallback when a row has no personId.
 *
 * Returns null when nobody is on acoustic, or the acoustic player has no vocal
 * mic of their own.
 */
export function findAcousticVocalistRf(members: DataPoolMember[]): string | null {
  const aco = members.find(m => /acoustic/i.test(m.position));
  if (!aco) return null;

  const match = members.find(m =>
    m !== aco &&
    /^RF\d+$/i.test(m.micAssignment ?? '') &&
    (aco.personId && m.personId ? m.personId === aco.personId : norm(m.name) === norm(aco.name)),
  );
  return match?.micAssignment ?? null;
}

/**
 * Lay out `orderedKeys`, relocating `acousticRfKey` into the slot immediately
 * before ACOUSTIC.
 *
 * Skipped (layout unchanged) when there's no ACOUSTIC slot, no paired mic, the
 * mic is already the neighbour, or the neighbouring slot has someone assigned to
 * it — we never hide a mic that's actually in use.
 */
export function applyAcousticSwap(
  orderedKeys:   string[],
  acousticRfKey: string | null,
  nameByRf:      Record<string, string>,
): MicSlot[] {
  const slots: MicSlot[] = orderedKeys.map(rfKey => ({ kind: 'card', rfKey }));
  if (!acousticRfKey) return slots;

  const acousticIdx = orderedKeys.indexOf('ACOUSTIC');
  if (acousticIdx < 1) return slots;

  const srcIdx = orderedKeys.indexOf(acousticRfKey);
  if (srcIdx < 0) return slots;

  const targetIdx = acousticIdx - 1;
  if (targetIdx === srcIdx) return slots;                   // already adjacent
  if (isRealPerson(nameByRf[orderedKeys[targetIdx]])) return slots; // neighbour in use

  slots[targetIdx] = { kind: 'card', rfKey: orderedKeys[srcIdx] };
  slots[srcIdx]    = { kind: 'placeholder', rfKey: orderedKeys[srcIdx], movedTo: orderedKeys[targetIdx] };
  return slots;
}
