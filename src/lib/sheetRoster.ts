import { readReceiverRoles } from './googleSheetSync';

/** "NA" / "N/A" (any case) in the RF_IEM sheet = nobody on that mic. */
export function isSheetNA(s: string | undefined | null): boolean {
  return !!s && /^n\/?a$/i.test(s.trim());
}

/** Sheet's short name ("JEFF", "HANNAH D", "Alan_R") refers to the PCO person? */
function samePerson(sheetName: string, pco: { name: string; nickname?: string }): boolean {
  const first = (s?: string) => (s ?? '').trim().replace(/_/g, ' ').split(/\s+/)[0]!.toLowerCase();
  const s = first(sheetName);
  return !!s && (s === first(pco.name) || s === first(pco.nickname));
}

export interface RfAssignment {
  name: string;
  position: string;
  nickname?: string;
  status?: string;
}

/**
 * Overlay the RF_IEM Google Sheet roster onto PCO's rfKey → assignment map,
 * in place. The sheet is the team's override of what PCO schedules:
 *   - Name "NA" (and no explicit initials) → the mic is vacant: the PCO
 *     assignment is removed, and the rfKey is returned so callers can also
 *     ignore the transmitter's programmed name for that slot.
 *   - A sheet name on a mic PCO left empty → fills it (manually added people).
 *   - A sheet name for a DIFFERENT person than PCO's → the sheet wins.
 *   - A sheet name for the SAME person (e.g. "JEFF" vs "Jeff Brazell") → PCO's
 *     full name is kept (better initials/photo matching).
 * Uses readReceiverRoles (60s cache, no PCO call). Never throws; if the sheet
 * is unavailable the map is left as PCO built it.
 */
export async function applySheetRoster(map: Map<string, RfAssignment>): Promise<Set<string>> {
  const vacant = new Set<string>();
  try {
    const roles = await readReceiverRoles();
    for (const [rfKey, role] of Object.entries(roles)) {
      const hasInitials = !!role.initials.trim() && !isSheetNA(role.initials);
      if (isSheetNA(role.name)) {
        if (!hasInitials) {
          map.delete(rfKey);
          vacant.add(rfKey);
        }
        continue;
      }
      const name = role.name.trim();
      if (!name) continue; // blank cell — leave PCO's assignment alone
      const pco = map.get(rfKey);
      if (!pco) {
        map.set(rfKey, { name, position: '' });
      } else if (!samePerson(name, pco)) {
        // Someone else is on this mic this week — the sheet wins. Keep the
        // slot's position label; drop PCO's nickname/status (another person's).
        map.set(rfKey, { name, position: pco.position });
      }
    }
  } catch { /* sheet unavailable — PCO-only */ }
  return vacant;
}
