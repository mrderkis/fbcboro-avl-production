/**
 * Matrix display destinations — shape, defaults, and pure helpers.
 *
 * Client-safe on purpose: the Command Center (a client component) needs the same
 * slug rules and core-display guards the server enforces. Anything touching `fs`
 * belongs in lib/matrix-displays.ts, which must never be imported by a client.
 *
 * Mirrors the config/uiDefaults.ts + lib/uiConfig.ts split.
 */

export interface DisplaySettings {
  name: string;
  slug: string;
  serviceCount: number;
  showSpecials: boolean;
  /**
   * Hide the parked sections of the Choir / Specials column — FUTURE WEEKS,
   * FOR CONSIDERATION, CHRISTMAS and anything else named in
   * config/specialSections.ts — along with the songs under them.
   *
   * Those sections are most of the Choir Rehearsal plan's length and are not
   * about the coming Sunday, so a booth screen that only needs this week can
   * drop them and keep the column inside its share of the screen.
   */
  hideParkedSections: boolean;
  /**
   * Lay the Choir / Specials out as two narrower columns instead of one —
   * Choir Rehearsal on its own, the remaining choirs sharing the second.
   *
   * The service columns give up the width: they are `1fr` against the
   * specials' `0.5fr`, so a second specials column narrows each week by about
   * a tenth rather than costing a week off the screen.
   */
  splitSpecials: boolean;
  // Inline type literal (not an interface) on purpose: TypeScript only grants an
  // implicit index signature to type literals, which is what lets this satisfy
  // MatrixView's TeamVisibilityState.
  teams: {
    vocalists: boolean;
    rhythm: boolean;
    tech: boolean;
    safety: boolean;
    orchestra: boolean;
    additionalSeating: boolean;
  };
  /** Per-URL size tuning so one layout can fit a 75" TV and a small booth monitor. */
  sizing: DisplaySizing;
}

export interface DisplaySizing {
  /** Whole-screen scale, % — shrinks/grows everything (boxes, gaps, text) together. */
  zoom: number;
  /** Text size, % — text (and the rows/initial circles sized to it) only. */
  text: number;
  /** Setlist box height in px (before zoom). */
  setlistHeight: number;
  /** Choir / Specials column width as a % of one service column. */
  specialsWidth: number;
}

/** min / max / step / default for each sizing knob — shared by the admin UI and the normalizer. */
export const SIZING_LIMITS: Record<keyof DisplaySizing, { min: number; max: number; step: number; def: number; unit: string; label: string }> = {
  zoom:          { min: 50,  max: 150, step: 5,  def: 100, unit: '%',  label: 'Overall Scale' },
  text:          { min: 60,  max: 160, step: 5,  def: 100, unit: '%',  label: 'Text Size' },
  setlistHeight: { min: 120, max: 800, step: 10, def: 400, unit: 'px', label: 'Setlist Height' },
  specialsWidth: { min: 25,  max: 150, step: 5,  def: 50,  unit: '%',  label: 'Specials Width' },
};

export const DEFAULT_SIZING: DisplaySizing = {
  zoom:          SIZING_LIMITS.zoom.def,
  text:          SIZING_LIMITS.text.def,
  setlistHeight: SIZING_LIMITS.setlistHeight.def,
  specialsWidth: SIZING_LIMITS.specialsWidth.def,
};

/** Clamp/round arbitrary input into a valid sizing; missing fields get defaults. */
export function coerceSizing(raw: unknown): DisplaySizing {
  const src = isPlainObject(raw) ? raw : {};
  const out = { ...DEFAULT_SIZING };
  for (const k of Object.keys(SIZING_LIMITS) as (keyof DisplaySizing)[]) {
    const n = Number(src[k]);
    const { min, max } = SIZING_LIMITS[k];
    if (Number.isFinite(n)) out[k] = Math.min(max, Math.max(min, Math.round(n)));
  }
  return out;
}

export type DisplayConfig = Record<string, DisplaySettings>;

/**
 * Displays whose routes are hand-written page files under src/app/matrix/.
 * They must always exist and must keep their slug — the Command Center may
 * retune what they show, but can never delete them or move their URL.
 */
export const CORE_DISPLAY_KEYS = ['PRODUCTION', 'WORSHIP', 'BROADCAST'] as const;

export type CoreDisplayKey = (typeof CORE_DISPLAY_KEYS)[number];

export function isCoreDisplayKey(key: string): key is CoreDisplayKey {
  return (CORE_DISPLAY_KEYS as readonly string[]).includes(key);
}

const TEAM_KEYS = [
  'vocalists',
  'rhythm',
  'tech',
  'safety',
  'orchestra',
  'additionalSeating',
] as const;

export const MIN_SERVICE_COUNT = 1;
export const MAX_SERVICE_COUNT = 6;

/**
 * Slugs that already belong to a hand-written route under src/app/matrix/.
 * A static segment always beats the [slug] segment, so a custom display given
 * one of these would silently never render. Rejected instead of shadowed.
 */
export const RESERVED_SLUGS = [
  'admin',
  'production',
  'worship',
  'broadcast',
  'last-week',
] as const;

export function isReservedSlug(slug: string): boolean {
  return (RESERVED_SLUGS as readonly string[]).includes(slugify(slug));
}

export const DEFAULT_CONFIG: DisplayConfig = {
  PRODUCTION: {
    name: 'Production Booth',
    slug: 'production',
    serviceCount: 4,
    showSpecials: true,
    hideParkedSections: false,
    splitSpecials: false,
    teams: { vocalists: true, rhythm: true, tech: true, safety: true, orchestra: false, additionalSeating: true },
    sizing: { ...DEFAULT_SIZING },
  },
  WORSHIP: {
    name: 'Worship Green Room',
    slug: 'worship',
    serviceCount: 4,
    showSpecials: true,
    hideParkedSections: false,
    splitSpecials: false,
    teams: { vocalists: true, rhythm: true, tech: true, safety: false, orchestra: false, additionalSeating: true },
    sizing: { ...DEFAULT_SIZING },
  },
  BROADCAST: {
    name: 'Broadcast Control',
    slug: 'broadcast',
    serviceCount: 2,
    showSpecials: false,
    hideParkedSections: false,
    splitSpecials: false,
    teams: { vocalists: true, rhythm: true, tech: true, safety: true, orchestra: false, additionalSeating: false },
    sizing: { ...DEFAULT_SIZING },
  },
};

/** URL-safe slug. Same rule the admin input enforces as you type. */
export function slugify(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
}

/** JSON key for a display. Derived from the slug so keys stay predictable. */
export function displayKeyFromSlug(slug: string): string {
  return slugify(slug).toUpperCase().replace(/-/g, '_');
}

function normalizeKey(key: string): string {
  return key.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function coerceTeams(raw: unknown): DisplaySettings['teams'] {
  const src = isPlainObject(raw) ? raw : {};
  const out = {} as Record<(typeof TEAM_KEYS)[number], boolean>;
  for (const key of TEAM_KEYS) out[key] = src[key] === true;
  return out;
}

/** Coerce one hand-editable JSON entry into a usable display, or null if unusable. */
function coerceDisplay(raw: unknown, key: string): DisplaySettings | null {
  if (!isPlainObject(raw)) return null;

  const slug = slugify(typeof raw.slug === 'string' ? raw.slug : key);
  if (!slug) return null; // no slug means no route to serve it on

  const count = Math.round(Number(raw.serviceCount));
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : key;

  return {
    name,
    slug,
    serviceCount: Number.isFinite(count)
      ? Math.min(MAX_SERVICE_COUNT, Math.max(MIN_SERVICE_COUNT, count))
      : 4,
    showSpecials: raw.showSpecials !== false,
    // Opt-in: a config written before this setting existed keeps showing
    // everything, which is what those displays show today.
    hideParkedSections: raw.hideParkedSections === true,
    // Opt-in, like hideParkedSections: an older config keeps the single column.
    splitSpecials: raw.splitSpecials === true,
    teams: coerceTeams(raw.teams),
    // Missing on configs written before sizing existed → today's look.
    sizing: coerceSizing(raw.sizing),
  };
}

/**
 * Normalize whatever is on disk (or came off the wire from the admin page) into
 * a config that is always safe to render:
 *   - every core display exists and keeps its hard-wired slug
 *   - slugs are unique, so a /matrix/<slug> lookup can never be ambiguous
 *   - file order is preserved, so the admin list doesn't reshuffle on save
 */
export function normalizeDisplayConfig(raw: unknown): DisplayConfig {
  const entries = isPlainObject(raw) ? Object.entries(raw) : [];
  const out: DisplayConfig = {};

  // Reserved slugs are taken up front: those routes are real page files, so a
  // custom display must never be able to shadow one.
  const takenSlugs = new Set<string>(RESERVED_SLUGS);

  for (const [rawKey, value] of entries) {
    const key = normalizeKey(rawKey);
    if (!key || key in out) continue;

    const display = coerceDisplay(value, key);
    if (!display) continue;

    if (isCoreDisplayKey(key)) {
      display.slug = DEFAULT_CONFIG[key].slug;
    } else if (takenSlugs.has(display.slug)) {
      continue; // duplicate slug — first one wins, the route can only serve one
    } else {
      takenSlugs.add(display.slug);
    }

    out[key] = display;
  }

  // /matrix/production, /matrix/worship and /matrix/broadcast are real routes
  // and always have to render something sane.
  for (const key of CORE_DISPLAY_KEYS) {
    if (!out[key]) out[key] = structuredClone(DEFAULT_CONFIG[key]);
  }

  return out;
}

/** Resolve a URL slug to its display. */
export function findDisplayBySlug(
  config: DisplayConfig,
  slug: string,
): { key: string; display: DisplaySettings } | null {
  const wanted = slugify(slug);
  if (!wanted) return null;
  for (const [key, display] of Object.entries(config)) {
    if (display.slug === wanted) return { key, display };
  }
  return null;
}
