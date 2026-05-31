/** Pure display formatters for the Live feature (no React, fully testable). */

/** Epoch ms → wall clock, e.g. "9:04 AM" (or "9:04:32 AM" with seconds). */
export function formatClock(ms: number | null, withSeconds = false): string {
  if (ms === null) return '—';
  return new Date(ms).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
  });
}

/** Seconds → "m:ss" (or "h:mm:ss" past an hour). Clamps negatives to 0. */
export function formatDuration(totalSecs: number): string {
  const s = Math.max(0, Math.round(totalSecs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Signed variance → "+1:05" (late), "-0:15" (early), or "On time". */
export function formatSignedSecs(secs: number): string {
  if (secs === 0) return 'On time';
  return `${secs > 0 ? '+' : '-'}${formatDuration(Math.abs(secs))}`;
}
