/**
 * The fixed Sunday service times this church runs. The Live feature builds one
 * "run" per entry and maps each to a Planning Center plan_time by matching the
 * local wall-clock HH:MM below against the plan_time's `starts_at`.
 *
 * Edit this list if service times change. `id` is a stable key used to store the
 * operator's runtime cue timestamps, so avoid changing existing ids.
 */
export interface ServiceTimeDef {
  /** Stable id (used as the runtime storage key). */
  id: string;
  /** Operator-facing label. */
  label: string;
  /** Local wall-clock start, 24h "HH:MM" — matched against PCO plan_times. */
  hhmm: string;
}

/** IANA timezone the `hhmm` values are expressed in (the building's local tz). */
export const SERVICE_TZ = 'America/New_York';

export const SERVICE_TIMES: ServiceTimeDef[] = [
  { id: 'svc-0815', label: '8:15 AM',  hhmm: '08:15' },
  { id: 'svc-0930', label: '9:30 AM',  hhmm: '09:30' },
  { id: 'svc-1100', label: '11:00 AM', hhmm: '11:00' },
];

/** Local "HH:MM" of an ISO timestamp in SERVICE_TZ, or null if unparseable. */
export function localHHMM(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  // en-GB → 24h "HH:MM"
  return new Date(ms).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: SERVICE_TZ,
  });
}
