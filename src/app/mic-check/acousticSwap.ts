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
    if (isRealPerson(vocal) && (!aco || sameFirstName(aco, vocal))) return pcoRf;
    // PCO's mic is vacated or now someone else's — look for the acoustic
    // player on another mic instead.
  }
  if (!aco) return null;
  const hits = Object.keys(nameByRf).filter(k => /^RF\d+$/i.test(k) && sameFirstName(nameByRf[k], aco));
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * Re-check the pairing against who is ACTUALLY on each receiver right now.
 *
 * `whoByRf` is each card's live identity: the receiver's programmed channel
 * name when it names a person (that's also what picks the card's photo), else
 * the roster name. When the packs get handed out differently from the roster —
 * Colin singing on the RF5 receiver while Ivy has RF2 — the roster pairing
 * would move Ivy's card next to ACOUSTIC. Here the ACOUSTIC card's person is
 * looked up among the RF cards instead; their mic wins if exactly one matches.
 */
export function confirmAcousticRf(rf: string | null, whoByRf: Record<string, string>): string | null {
  const aco = whoByRf['ACOUSTIC'];
  if (!isRealPerson(aco)) return rf;                         // no live info — trust the roster
  if (rf && isRealPerson(whoByRf[rf]) && sameFirstName(whoByRf[rf], aco)) return rf;
  const hits = Object.keys(whoByRf).filter(k =>
    /^RF\d+$/i.test(k) && isRealPerson(whoByRf[k]) && sameFirstName(whoByRf[k], aco));
  if (hits.length === 1) return hits[0]!;
  // Ambiguous or not found: keep the roster's pick only if nobody else is on it.
  return rf && !isRealPerson(whoByRf[rf]) ? rf : null;
}

/** A card's live identity for confirmAcousticRf: receiver name if it's a person, else roster name. */
export function liveWho(c: { name: string; hardwareName: string; vacant?: boolean }): string {
  if (c.vacant) return '';
  return isRealPerson(c.hardwareName) ? c.hardwareName : c.name;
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
