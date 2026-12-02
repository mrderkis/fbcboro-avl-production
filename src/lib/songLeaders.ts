/**
 * Who leads a song — the single parser for the booth's description convention.
 *
 * Two forms are understood, and a description may mix them:
 *
 *   <Jeff - Lead>          the original angle tag (one leader)
 *
 *   Jeff: Duet            the line form, which is what makes a song able to
 *   Jane: Duet            name more than one person
 *
 *   Jeff & Jane: Duet     the same thing on one line
 *
 * The line form is deliberately narrow so ordinary item notes are never
 * mistaken for a leader: the text before the colon has to look like a person's
 * name (and not be a known note heading such as "Scripture:"), and the text
 * after it has to START with a role word — "Lead", "Solo", "Duet" and friends.
 * Anything else on the line is kept as part of the role, so "Jane: Duet (v2)"
 * reads as written on the screens.
 *
 * Everything from an "Additional Seating:" heading onward is ignored here; that
 * room's leader has its own parser (parseAdditionalSeatingTag in src/lib/pco.ts).
 *
 * This module is dependency-free on purpose — the monitor/micboard client
 * components import it, so it must not drag src/lib/pco.ts's fs/fetch code into
 * the browser bundle.
 */

export interface SongLeader {
  /** Name as written in the description, or the PCO assignee's full name. */
  name: string;
  /** "Lead", "Solo", "Duet", … — empty when the person was never tagged. */
  role: string;
}

/** A role value must start with one of these for the line to name a leader. */
const ROLE_PATTERN =
  /^(?:worship\s+)?(?:co-?\s?)?(?:lead(?:s|er|ing)?|solo(?:ist)?|duet|trio|quartet|quintet|group|ensemble|feature[ds]?|harmon(?:y|ies)|bgvs?|unison|a\s?cappella)\b/i;

/** Line keys that are notes to the booth, never a person. */
const NON_NAME_KEYS = new Set([
  'note', 'notes', 'scripture', 'reading', 'key', 'bpm', 'tempo', 'ccli',
  'video', 'lighting', 'lights', 'stage', 'camera', 'click', 'pads', 'track',
  'tracks', 'transition', 'announcement', 'announcements', 'prayer', 'band',
  'vocals', 'vocal', 'tech', 'as', 'additional seating', 'intro', 'outro',
  'sequence', 'pastor', 'speaker', 'title', 'song', 'songs', 'reminder',
  'reminders', 'info', 'todo', 'arrangement', 'time', 'length',
]);

/** 1–3 words of letters (apostrophes, hyphens and initials allowed). */
const NAME_SHAPE = /^\p{L}[\p{L}'’.\-]*(?:\s+\p{L}[\p{L}'’.\-]*){0,2}$/u;

/** "Jeff & Jane", "Jeff / Jane", "Jeff and Jane" → ["Jeff", "Jane"]. */
const NAME_SEPARATOR = /\s*(?:&|\+|\/|,|\band\b)\s*/i;

/** A leader line: "<key>: <value>" with nothing else on the line. */
const LINE_FORM = /^\s*([^:\n]{1,60}?)\s*:\s*(\S.*?)\s*$/;

/** Where the Additional Seating block starts, or the end of the string. */
function seatingCut(text: string): number {
  return /Additional\s+Seating\s*:/i.exec(text)?.index ?? text.length;
}

function normalizeRole(role: string): string {
  const clean = role.replace(/\s+/g, ' ').trim();
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : '';
}

/** Split a name side into individual, plausible person names. Empty when any
 *  piece doesn't look like a name — that rejects the whole line. */
function splitNames(side: string): string[] | null {
  const pieces = side.split(NAME_SEPARATOR).map((p) => p.trim()).filter(Boolean);
  if (pieces.length === 0) return null;
  for (const p of pieces) {
    if (NON_NAME_KEYS.has(p.toLowerCase())) return null;
    if (!NAME_SHAPE.test(p)) return null;
  }
  return pieces;
}

/** Add a leader, keeping the first spelling of a name but filling in a role
 *  that the earlier mention didn't carry. */
function pushLeader(out: SongLeader[], name: string, role: string): void {
  const existing = out.find((l) => namesMatch(l.name, name));
  if (existing) {
    if (!existing.role && role) existing.role = role;
    return;
  }
  out.push({ name, role });
}

/**
 * Every leader named in a PCO item description, in the order written.
 * Returns an empty array when the description names nobody.
 */
export function parseSongLeaderTags(description: string | null | undefined): SongLeader[] {
  const text = (description ?? '').slice(0, seatingCut(description ?? ''));
  if (!text.trim()) return [];

  const out: SongLeader[] = [];

  // Angle tags first — they are the older, more explicit form.
  for (const match of text.matchAll(/<([^>]+)>/g)) {
    const content = match[1].trim();
    const dashIdx = content.indexOf(' - ');
    if (dashIdx === -1) continue;
    const names = splitNames(content.slice(0, dashIdx));
    const role  = normalizeRole(content.slice(dashIdx + 3));
    if (!names || !role) continue;
    for (const name of names) pushLeader(out, name, role);
  }

  // Then the line form.
  for (const line of text.split('\n')) {
    const m = LINE_FORM.exec(line);
    if (!m) continue;
    const names = splitNames(m[1]);
    if (!names) continue;
    const value = m[2].trim();
    if (!ROLE_PATTERN.test(value)) continue;
    const role = normalizeRole(value);
    for (const name of names) pushLeader(out, name, role);
  }

  return out;
}

/**
 * The description with every leader tag/line removed, so the operator notes
 * that remain can be shown on their own. The Additional Seating block is left
 * untouched — it is read separately.
 */
export function stripSongLeaderTags(description: string | null | undefined): string {
  const raw = description ?? '';
  const cut  = seatingCut(raw);
  const head = raw.slice(0, cut);
  const tail = raw.slice(cut);

  const kept = head.split('\n').filter((line) => {
    const m = LINE_FORM.exec(line);
    if (!m) return true;
    const names = splitNames(m[1]);
    return !(names && ROLE_PATTERN.test(m[2].trim()));
  });

  return `${kept.join('\n')}${tail}`.replace(/<[^>]*>/g, '');
}

/** Name spellings that should be treated as the same person: full name,
 *  first + last initial, and first name alone. */
export function nameForms(name: string): string[] {
  const clean = name.replace(/\.$/, '').replace(/_/g, ' ').trim().toLowerCase();
  if (!clean) return [];
  const parts = clean.split(/\s+/);
  const forms = [clean];
  if (parts.length >= 2 && parts[1]) forms.push(`${parts[0]} ${parts[1][0]}`);
  if (parts[0]) forms.push(parts[0]);
  return [...new Set(forms)];
}

/** True when two spellings plausibly name the same person ("Jeff Brazell" /
 *  "Jeff"). Single letters never match — an initial is not a name. */
export function namesMatch(a: string, b: string): boolean {
  const bForms = new Set(nameForms(b));
  return nameForms(a).some((f) => f.length > 1 && bForms.has(f));
}

/**
 * Merge PCO's official item assignments (full names, no role) with the leaders
 * tagged in the description (the role, and the only source on plans nobody has
 * assigned in PCO yet).
 *
 * Officials come first and keep their full PCO spelling; a tag naming the same
 * person supplies their role rather than adding a second entry.
 */
export function mergeSongLeaders(official: string[], tagged: SongLeader[]): SongLeader[] {
  const out: SongLeader[] = [];
  for (const name of official) {
    const tag = tagged.find((t) => namesMatch(t.name, name));
    pushLeader(out, name, tag?.role ?? '');
  }
  for (const t of tagged) pushLeader(out, t.name, t.role);
  return out;
}

/**
 * Everyone leading a stored song assignment. Pools written before multi-leader
 * support carry only the single `leader`/`role` pair, so fall back to it.
 */
export function songLeadersOf(
  sa: { leader: string; role: string; leaders?: SongLeader[] },
): SongLeader[] {
  if (sa.leaders && sa.leaders.length > 0) return sa.leaders;
  return sa.leader ? [{ name: sa.leader, role: sa.role ?? '' }] : [];
}
