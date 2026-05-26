/**
 * PCO API call telemetry → Google Sheet.
 *
 * Records every PCO HTTP call, every 429 rate-limit response (with the
 * Retry-After hint), and any non-retryable network error, then flushes a
 * single summary row to the "PCO" tab of the shared Google Sheet on an
 * interval. We never log per-call rows — the goal is "X calls of these kinds
 * in the last minute, with N retries", not raw access logs.
 *
 * Reuses the GOOGLE_SHEET_ID + GOOGLE_SERVICE_ACCOUNT_PATH that the existing
 * googleSheetSync.ts module is already configured with.
 *
 * Failures here are non-fatal: if the sheet is unreachable, we log to the
 * server console and drop the snapshot — app behaviour is unaffected.
 */

import { readFile } from 'fs/promises';
import path from 'path';
import { JWT } from 'google-auth-library';

const SCOPES        = ['https://www.googleapis.com/auth/spreadsheets'];
const TAB_NAME      = 'PCO';
const FLUSH_INTERVAL_MS = 60_000; // one summary row per minute when active

interface CallStats {
  windowStart:        number;
  callsByEndpoint:    Map<string, number>;
  totalCalls:         number;
  rateLimit429Count:  number;
  retryAfterMaxSec:   number;
  retryAfterTotalSec: number;
  errors:             string[];
}

function freshStats(): CallStats {
  return {
    windowStart:        Date.now(),
    callsByEndpoint:    new Map(),
    totalCalls:         0,
    rateLimit429Count:  0,
    retryAfterMaxSec:   0,
    retryAfterTotalSec: 0,
    errors:             [],
  };
}

let stats: CallStats             = freshStats();
let cachedClient: JWT | null     = null;
let flushTimer: NodeJS.Timeout | null = null;
let flushInFlight = false;

/**
 * Collapse the endpoint into a stable bucket so different IDs don't explode
 * the description column. E.g. "/plans/12345/items?order=sequence" → "/plans/:id/items".
 */
function normalizeEndpoint(endpoint: string): string {
  const noQuery = endpoint.split('?')[0] ?? '';
  const noOrigin = noQuery.replace(/^https?:\/\/[^/]+/, '');
  return noOrigin.replace(/\/\d+(?=\/|$)/g, '/:id');
}

export function recordCall(endpoint: string): void {
  const key = normalizeEndpoint(endpoint);
  stats.callsByEndpoint.set(key, (stats.callsByEndpoint.get(key) ?? 0) + 1);
  stats.totalCalls++;
}

export function record429(retryAfterSec: number): void {
  stats.rateLimit429Count++;
  if (retryAfterSec > stats.retryAfterMaxSec) stats.retryAfterMaxSec = retryAfterSec;
  stats.retryAfterTotalSec += retryAfterSec;
}

export function recordError(message: string): void {
  // Keep at most 5 distinct error strings per window to bound row size.
  if (stats.errors.length < 5 && !stats.errors.includes(message)) {
    stats.errors.push(message);
  }
}

// ─── Google Sheets auth (same pattern as googleSheetSync.ts) ───────────────────

async function getAuthClient(): Promise<JWT | null> {
  if (cachedClient) return cachedClient;
  const credPath = process.env.GOOGLE_SERVICE_ACCOUNT_PATH;
  if (!credPath) return null;
  try {
    const absPath = path.isAbsolute(credPath)
      ? credPath
      : path.join(process.cwd(), credPath);
    const raw = await readFile(absPath, 'utf-8');
    const key = JSON.parse(raw) as { client_email: string; private_key: string };
    cachedClient = new JWT({ email: key.client_email, key: key.private_key, scopes: SCOPES });
    return cachedClient;
  } catch (err) {
    console.warn('[pco-logger] auth setup failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

// ─── Flush ─────────────────────────────────────────────────────────────────────

async function flushToSheet(): Promise<void> {
  if (flushInFlight) return;
  if (stats.totalCalls === 0 && stats.errors.length === 0) return;

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) return;

  // Snapshot + reset before async work so concurrent recordCall() lands in the
  // next window instead of getting lost.
  const snapshot = stats;
  stats = freshStats();

  flushInFlight = true;
  try {
    const client = await getAuthClient();
    if (!client) return;
    const tokenResp = await client.getAccessToken();
    const token = tokenResp?.token;
    if (!token) return;

    // Local, human-readable timestamp (server tz, e.g. "May 20, 2026, 8:33:14 AM").
    const ts = new Date(snapshot.windowStart).toLocaleString('en-US', {
      month:  'short',
      day:    'numeric',
      year:   'numeric',
      hour:   'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
    const description = Array.from(snapshot.callsByEndpoint.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}: ${v}`)
      .join(', ');
    const errors = snapshot.errors.join(' | ');

    const row: (string | number)[] = [
      ts,
      snapshot.totalCalls,
      description,
      snapshot.rateLimit429Count,
      snapshot.retryAfterMaxSec,
      snapshot.retryAfterTotalSec,
      errors,
    ];

    // Use values.append — Sheets finds the next empty row after row 2.
    const range = `${encodeURIComponent(TAB_NAME)}!A2:G2`;
    const url   = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;

    const res = await fetch(url, {
      method:  'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify({ values: [row] }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn(`[pco-logger] sheet append failed ${res.status}: ${body.slice(0, 200)}`);
    }
  } catch (err) {
    console.warn('[pco-logger] flush error:', err instanceof Error ? err.message : err);
  } finally {
    flushInFlight = false;
  }
}

/**
 * Start the periodic flusher. Idempotent — safe to call multiple times.
 * No-ops if GOOGLE_SHEET_ID / GOOGLE_SERVICE_ACCOUNT_PATH aren't set.
 */
export function startPcoLogger(): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => {
    flushToSheet().catch(err => {
      console.warn('[pco-logger] unhandled flush error:', err instanceof Error ? err.message : err);
    });
  }, FLUSH_INTERVAL_MS);
  // Don't keep the process alive just for this.
  flushTimer.unref?.();
}

export function stopPcoLogger(): void {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
}
