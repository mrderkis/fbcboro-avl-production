/**
 * Centralized, user-editable UI configuration — the single source of truth for
 * every "tweakable" visual value across the app (card sizes, image scales, fonts).
 *
 * HOW THIS WORKS
 * ──────────────
 *  - The DEFAULTS in this file are checked into git and are the baseline that the
 *    "Reset to default" buttons restore to. They reproduce the original hardcoded
 *    look exactly, so when nothing is overridden the app looks identical to before.
 *  - Live overrides are saved to /src/data/ui-config.json (see src/lib/uiConfig.ts)
 *    and deep-merged on top of these defaults at read time.
 *  - The /config page edits these values; saving broadcasts a `config:update`
 *    socket event so every open browser (monitors, stage plot) updates in real time.
 *
 * ADDING A NEW EDITABLE VALUE LATER
 * ─────────────────────────────────
 *  1. Add the field to the relevant interface below + a default value here.
 *  2. Read it in the consuming component (via the config prop / live state).
 *  3. Add a control for it in ConfigClient.
 * Reset-to-default works automatically for any field, because reset simply
 * restores this object for the chosen section.
 */

/** Per-monitor sizing/positioning (monitor1 + monitor2 share this shape). */
export interface MonitorUiConfig {
  /**
   * Width of each receiver card in 1920×1080 stage-space pixels. Everything
   * inside the card (ring, sparkline, paddings, text max-width, inter-card gap)
   * scales in proportion to this. 187 = current design.
   */
  cardWidthPx: number;
  /** Background image zoom multiplier. 1 = current `cover` fit. */
  bgScale: number;
  /** Background image horizontal nudge, % of canvas width. 0 = centered. */
  bgOffsetXPct: number;
  /** Background image vertical nudge, % of canvas height. 0 = centered. */
  bgOffsetYPct: number;
}

/** Per-card style override for an individual stage-plot puck (all fields optional). */
export interface StageCardOverride {
  /** Uniform size multiplier for this one card (scales the box + its text). */
  scale?: number;
}

/** Stage-plot person-card sizing. Global default + per-card overrides. */
export interface StageUiConfig {
  /**
   * Default uniform size multiplier for every puck card (box + text together).
   * 1 = current design (120×88). Applied via CSS transform so drag/snap math
   * is unaffected.
   */
  cardScale: number;
  /** Stage background image zoom multiplier. 1 = current fit. */
  bgScale: number;
  /**
   * Per-card size overrides keyed by the card's stable id (its rfKey).
   * A card with no entry uses `cardScale`. Resetting one card removes its entry.
   */
  cardOverrides: Record<string, StageCardOverride>;
}

/** Settings that apply uniformly to ALL people photos, everywhere. */
export interface PeopleUiConfig {
  /**
   * Uniform zoom applied to every person photo (monitor cards + stage cards).
   * 1 = current. Scales the image inside its frame; the frame/crop is unchanged.
   */
  photoScale: number;
}

/**
 * Text sizing for the /live/show presenter screen. The show text auto-fits the
 * window width; these multipliers nudge each zone bigger/smaller on top of the
 * fit (1 = the auto-fit baseline). Lets the booth dial in readability per TV.
 */
export interface LiveShowUiConfig {
  /** Big pre-service / next-week countdown number. */
  countdownScale: number;
  /** On-air current item title + remaining timer. */
  currentScale: number;
  /** Previous / next / "first up" upcoming info. */
  upcomingScale: number;
  /** Vertical spacing between the previous / current / next zones. 1 = default. */
  gapScale: number;
  /** Width of the content column as a % of the viewport (50–100). 94 = default. */
  contentWidthPct: number;
}

export interface UiConfig {
  monitor1: MonitorUiConfig;
  monitor2: MonitorUiConfig;
  stage: StageUiConfig;
  people: PeopleUiConfig;
  liveShow: LiveShowUiConfig;
}

/** The width the monitor card geometry was originally designed against. */
export const MONITOR_DESIGN_WIDTH = 235;

export const DEFAULT_UI_CONFIG: UiConfig = {
  monitor1: { cardWidthPx: 187, bgScale: 1, bgOffsetXPct: 0, bgOffsetYPct: 0 },
  monitor2: { cardWidthPx: 187, bgScale: 1, bgOffsetXPct: 0, bgOffsetYPct: 0 },
  stage: {
    cardScale: 1,
    bgScale: 1,
    cardOverrides: {},
  },
  people: { photoScale: 1 },
  liveShow: { countdownScale: 1, currentScale: 1, upcomingScale: 1, gapScale: 1, contentWidthPct: 94 },
};

/** Section keys usable with the reset action. */
export type UiConfigSection = keyof UiConfig;
