'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fetchProductionMeeting } from '@/app/actions/production-meeting';
import type {
  MeetingItem,
  MeetingPlan,
  MeetingServiceTime,
  MeetingSlot,
  ProductionMeetingData,
} from '@/app/actions/production-meeting';
import type { SpecialPlan, TeamCategory } from '@/app/actions/matrix';
import { saveUiConfigAction, resetUiConfigAction } from '@/app/actions/uiConfig';
import type { ProductionMeetingUiConfig, UiConfig } from '@/config/uiDefaults';
import { slotLabel } from '@/lib/positionLabels';

// ─── Formatting ───────────────────────────────────────────────────────────────
// Times arrive as ISO and are formatted here, in the browser, so the board reads
// in the timezone of whoever is looking at it.

function clock(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/** Column heading for a service time: "8:15", "11:00", "6:00p". */
function shortClock(iso: string): string {
  const d = new Date(iso);
  const hours = d.getHours();
  const h12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${h12}:${String(d.getMinutes()).padStart(2, '0')}${hours >= 12 ? 'p' : ''}`;
}

/** 279 → "4:39". Blank for zero-length items so the column stays quiet. */
function duration(sec: number): string {
  if (!sec) return '';
  const m = Math.floor(sec / 60);
  return `${m}:${String(sec % 60).padStart(2, '0')}`;
}

/**
 * How old the run sheet on screen is. The board reads from the last sync rather
 * than from PCO, so the date has to be on screen when that sync wasn't today —
 * "Synced 9:14 AM" would otherwise read as fresh a week later.
 */
function syncedLabel(iso: string): string {
  if (!iso) return 'Never synced';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Never synced';
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? `Synced ${clock(iso)}`
    : `Synced ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${clock(iso)}`;
}

/** 3180 → "53 min". Used for the plan total. */
function totalMinutes(sec: number): string {
  if (!sec) return '—';
  return `${Math.round(sec / 60)} min`;
}

// ─── Highlighting ─────────────────────────────────────────────────────────────
// Descriptions come out of PCO as free text, and two things inside them are what
// people actually hunt for in a meeting: the passage being preached, and who is
// out front on a song. Both get pulled out of the sentence and given a colour so
// they can be found without reading the line.

const BOOKS = [
  'Genesis|Gen', 'Exodus|Exod?', 'Leviticus|Lev', 'Numbers|Num', 'Deuteronomy|Deut',
  'Joshua|Josh', 'Judges|Judg', 'Ruth', 'Samuel|Sam', 'Kings|Kgs', 'Chronicles|Chron|Chr',
  'Ezra', 'Nehemiah|Neh', 'Esther|Esth', 'Job', 'Psalms|Psalm|Pss|Psa|Ps',
  'Proverbs|Prov', 'Ecclesiastes|Eccl', 'Song of Solomon|Song of Songs',
  'Isaiah|Isa', 'Jeremiah|Jer', 'Lamentations|Lam', 'Ezekiel|Ezek', 'Daniel|Dan',
  'Hosea|Hos', 'Joel', 'Amos', 'Obadiah|Obad', 'Jonah', 'Micah|Mic', 'Nahum|Nah',
  'Habakkuk|Hab', 'Zephaniah|Zeph', 'Haggai|Hag', 'Zechariah|Zech', 'Malachi|Mal',
  'Matthew|Matt|Mt', 'Mark|Mk', 'Luke|Lk', 'John|Jn', 'Acts', 'Romans|Rom',
  'Corinthians|Cor', 'Galatians|Gal', 'Ephesians|Eph', 'Philippians|Phil',
  'Colossians|Col', 'Thessalonians|Thess', 'Timothy|Tim', 'Titus', 'Philemon|Phlm',
  'Hebrews|Heb', 'James|Jas', 'Peter|Pet', 'Jude', 'Revelation|Rev',
].join('|');

/**
 * "John 3:16", "1 Cor 13:4-7", "Psalm 23", "Rom 8:28, 31".
 * A chapter number is required, so a person called Mark is never mistaken for
 * the gospel.
 */
const SCRIPTURE = new RegExp(
  // The leading \b matters: without it "from 1 Cor" matches the "rom" in "from".
  String.raw`\b(?:[1-3]\s*)?(?:${BOOKS})\b\.?\s*\d{1,3}` +
    String.raw`(?::\d{1,3}(?:\s*[-–]\s*\d{1,3})?)?` +
    String.raw`(?:\s*[,;]\s*\d{1,3}(?::\d{1,3})?(?:\s*[-–]\s*\d{1,3})?)*`,
  'i',
);

/**
 * Who is out front: "Colin Lead", "COLIN (LEAD)", "Lead: Colin Smith",
 * "Lead Vocal - Sarah". Names are whatever sits next to the word, so the
 * stop-word guard keeps ordinary sentences ("worship will lead into…") out.
 */
const NAME = String.raw`[A-Za-z][\w'’.-]*(?:\s+[A-Z][\w'’.-]*)?`;
const NOT_A_NAME = String.raw`(?!(?:the|will|to|and|who|they|he|she|we|band|team|song|songs|worship|choir|us|you|our|service|set)\b)`;
const LEAD = new RegExp(
  // "Lead: Colin" / "Lead Vocal - Sarah Jones"
  String.raw`(?:\b(?:lead(?:er|s|ing)?)\s*(?:vocals?(?:ist)?)?\s*[:\-–]\s*${NOT_A_NAME}${NAME})` +
    '|' +
    // "Colin Lead" / "COLIN (LEAD)" / "Sarah Jones — lead vocal"
    String.raw`(?:\b${NOT_A_NAME}${NAME}\s*[-–(]?\s*\b(?:lead(?:er|s|ing)?)\b\s*(?:vocals?(?:ist)?)?\)?)`,
  'i',
);

const MARKUP = new RegExp(`(${SCRIPTURE.source})|(${LEAD.source})`, 'gi');

const LEAD_PILL = 'rounded px-1.5 py-px bg-[#35E1E5] text-black font-black whitespace-nowrap';
const SCRIPTURE_PILL =
  'rounded px-1.5 py-px bg-[#E5B429]/20 text-[#E5B429] border border-[#E5B429]/50 font-black whitespace-nowrap';

/** A "Lead:" / "Worship Leader:" label — whoever follows it is the lead. */
const LEAD_LABEL = /\blead(?:er|s|ing)?\b/i;

/**
 * Splits a line into plain text and highlighted spans. Everything is a plain
 * string walk — no HTML is ever built from PCO text.
 */
function highlight(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  MARKUP.lastIndex = 0;

  for (let m = MARKUP.exec(text); m; m = MARKUP.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const isScripture = m[1] !== undefined;
    out.push(
      <span
        key={`${m.index}-${m[0]}`}
        className={isScripture ? SCRIPTURE_PILL : LEAD_PILL}
      >
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
    if (m[0].length === 0) MARKUP.lastIndex++;   // belt and braces against a zero-width match
  }

  if (last < text.length) out.push(text.slice(last));
  return out;
}

// ─── Description lines ────────────────────────────────────────────────────────

/**
 * "Additional Seating:" — a leading label. Digits are excluded so a verse
 * reference ("John 3:16") is never mistaken for one.
 */
const LABEL = /^([A-Za-z][A-Za-z \/&'’-]{0,31}):[ \t]*(.*)$/;

interface DescLine {
  /** The bit before the colon, when the line opens with one. */
  label: string | null;
  value: string;
}

/**
 * Splits a PCO description into the lines the board shows.
 *
 * A label typed on its own line with its answer underneath — "Additional
 * Seating:" then "Colin Lead" — is pulled back onto a single line. That is how
 * it is meant to be read, and two half-lines stacked up read as two unrelated
 * facts.
 */
function descriptionLines(text: string): DescLine[] {
  const raw = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const out: DescLine[] = [];

  for (let i = 0; i < raw.length; i++) {
    const m = LABEL.exec(raw[i]);
    if (!m) {
      out.push({ label: null, value: raw[i] });
      continue;
    }
    let value = m[2].trim();
    // Only borrow the next line when this one has no answer of its own, and the
    // next isn't a label in its own right.
    if (!value && i + 1 < raw.length && !LABEL.test(raw[i + 1])) {
      value = raw[i + 1];
      i++;
    }
    out.push({ label: m[1].trim(), value });
  }
  return out;
}

// ─── Shrink-to-fit text ───────────────────────────────────────────────────────

/**
 * One line of text that never wraps: if it is too wide for its slot it is scaled
 * down until it fits. Three run sheets sit side by side on this board, so titles
 * and descriptions are routinely wider than their column — wrapping them turns
 * every row into a different height and the whole thing stops scanning as a
 * table. Scaling keeps every row exactly one line tall.
 */
function FitText({
  text,
  children,
  className = '',
  style,
  min = 0.45,
}: {
  /** The plain string — measured against, and used for the hover tooltip. */
  text: string;
  /** Optional rich rendering of that same string (highlighted spans). */
  children?: React.ReactNode;
  className?: string;
  /** Inline styling — this is where the configured font size arrives. */
  style?: React.CSSProperties;
  /** Floor on the scale factor — below this, text is small enough to be useless. */
  min?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLSpanElement>(null);
  const [scale, setScale] = useState(1);

  useLayoutEffect(() => {
    const measure = () => {
      const outer = box.current;
      const inner = line.current;
      if (!outer || !inner) return;
      const avail = outer.clientWidth;
      // scrollWidth is the laid-out width and ignores the transform, so this
      // measurement stays stable no matter what scale is currently applied.
      const wanted = inner.scrollWidth;
      setScale(avail > 0 && wanted > avail ? Math.max(min, avail / wanted) : 1);
    };

    measure();
    const ro = new ResizeObserver(measure);
    if (box.current) ro.observe(box.current);
    // Webfonts land after first paint and change every width on the board.
    void document.fonts?.ready.then(measure).catch(() => {});
    return () => ro.disconnect();
    // fontSize is a dependency in its own right: the config panel changes it
    // without the text changing, and the fit has to be recomputed.
  }, [text, min, className, style?.fontSize]);

  return (
    <div ref={box} className={`min-w-0 overflow-hidden ${className}`} style={style} title={text}>
      <span
        ref={line}
        className="inline-block whitespace-nowrap origin-left"
        style={{ transform: scale === 1 ? undefined : `scale(${scale})` }}
      >
        {children ?? text}
      </span>
    </div>
  );
}

// ─── Sizing ───────────────────────────────────────────────────────────────────
// Every size on the board is derived from the config section, so the gear button
// moves all of them together and the table never falls out of proportion. They
// are plain numbers applied as inline styles rather than Tailwind's `text-[23px]`
// — those are compiled ahead of time and can't take a value picked at runtime.

interface Size {
  title: number; keyText: number; lenText: number; desc: number;
  head: number; headTime: number; section: number;
  cellH: number; cellText: number; teamText: number;
  keyCol: string; timeCol: string; lenCol: string;
  slotLabel: number; dates: number; series: number;
  /** Row padding, px. Density trades items-on-screen against breathing room. */
  padY: number;
}

function sizesFor(cfg: ProductionMeetingUiConfig, expanded: boolean): Size {
  const k = cfg.textScale * (expanded ? cfg.expandedScale : 1);
  const px = (n: number) => Math.max(1, Math.round(n * k));
  return {
    title: px(cfg.titlePx),
    keyText: px(cfg.titlePx * 0.74),
    lenText: px(cfg.titlePx * 0.74),
    desc: px(cfg.descPx),
    head: px(13),
    headTime: px(15),
    section: px(cfg.sectionPx),
    cellH: px(26),
    cellText: px(16),
    teamText: px(cfg.teamTextPx),
    keyCol: `${px(46)}px`,
    timeCol: `${px(cfg.timeColPx)}px`,
    lenCol: `${px(52)}px`,
    slotLabel: px(expanded ? 26 : 24),
    dates: px(expanded ? 21 : 19),
    series: px(16),
    padY: Math.max(1, Math.round(6 * cfg.density * k)),
  };
}

function gridTemplate(
  sz: Size,
  serviceCount: number,
  showKey: boolean,
  showLength: boolean,
): string {
  return [
    'minmax(0, 1fr)',
    showKey ? sz.keyCol : null,
    ...Array.from({ length: serviceCount }, () => sz.timeCol),
    showLength ? sz.lenCol : null,
  ]
    .filter(Boolean)
    .join(' ');
}

// ─── Small facts ──────────────────────────────────────────────────────────────
// The row itself stays one uniform line. Everything the board has learned from
// elsewhere — who leads, what it actually ran, whether it changed this week —
// goes on a chip line underneath, where it can be scanned or ignored.

const CHIP = 'rounded px-1.5 py-px font-black whitespace-nowrap leading-none';

function Chip({ tone, children, size }: {
  tone: 'lead' | 'warn' | 'over' | 'under' | 'quiet';
  children: React.ReactNode;
  size: number;
}) {
  const tones: Record<string, string> = {
    lead:  'bg-[#35E1E5] text-black',
    warn:  'bg-[#E5B429] text-black',
    over:  'bg-[#E5B429]/20 text-[#E5B429] border border-[#E5B429]/50',
    under: 'bg-[#35E1E5]/15 text-[#35E1E5] border border-[#35E1E5]/40',
    quiet: 'bg-white/10 text-white/60',
  };
  return (
    <span className={`${CHIP} ${tones[tone]}`} style={{ fontSize: size }}>
      {children}
    </span>
  );
}

/** "+0:33" / "-1:12" against the planned length. */
function delta(actualSec: number, plannedSec: number): string {
  const d = actualSec - plannedSec;
  const sign = d < 0 ? '-' : '+';
  const abs = Math.abs(d);
  return `${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, '0')}`;
}

/** Everything a production meeting should be asked about before Sunday. */
function checksFor(plan: MeetingPlan): string[] {
  const out: string[] = [];
  const items = plan.items.filter((i) => i.type !== 'header');
  const noKey = items.filter((i) => i.type === 'song' && !i.keyName).length;
  const noLength = items.filter((i) => !i.lengthSec).length;
  const orphan = items.filter(
    (i) => plan.serviceTimes.length > 0 && i.serviceTimeIds.length === 0,
  ).length;
  if (noKey) out.push(`${noKey} song${noKey > 1 ? 's' : ''} with no key`);
  if (noLength) out.push(`${noLength} item${noLength > 1 ? 's' : ''} with no length`);
  if (orphan) out.push(`${orphan} in no service`);
  for (const t of plan.removedTitles ?? []) out.push(`Dropped: ${t}`);
  return out;
}

/** Every scripture reference on the plan, in run-sheet order, de-duplicated. */
function scriptureDigest(plan: MeetingPlan): string[] {
  const found: string[] = [];
  for (const item of plan.items) {
    for (const line of item.description.split('\n')) {
      MARKUP.lastIndex = 0;
      for (let m = MARKUP.exec(line); m; m = MARKUP.exec(line)) {
        if (m[1] !== undefined && !found.includes(m[0].trim())) found.push(m[0].trim());
        if (!m[0].length) MARKUP.lastIndex++;
      }
    }
  }
  return found;
}

/** "Colin — Song Title" for every song with a known leader. */
function leadDigest(plan: MeetingPlan): { leader: string; title: string }[] {
  return plan.items
    .filter((i) => i.type === 'song' && i.leader)
    .map((i) => ({ leader: i.leader as string, title: i.title }));
}

function DigestStrip({ plan, sz }: { plan: MeetingPlan; sz: Size }) {
  const refs = scriptureDigest(plan);
  const leads = leadDigest(plan);
  if (!refs.length && !leads.length) return null;

  return (
    <div className="mx-2 mt-2 rounded-lg border border-[#35E1E5]/25 bg-[#10313A]/40 px-2 py-1.5 flex flex-col gap-1">
      {leads.length > 0 && (
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-black uppercase tracking-widest text-white/40 shrink-0"
                style={{ fontSize: sz.head }}>Leads</span>
          <FitText
            text={leads.map((l) => `${l.leader} — ${l.title}`).join('   ·   ')}
            style={{ fontSize: sz.desc }}
            className="font-bold text-white/85 flex-1"
          >
            {leads.map((l, i) => (
              <span key={i}>
                {i > 0 && <span className="text-white/25 mx-2">·</span>}
                <span className={`${CHIP} bg-[#35E1E5] text-black`}>{l.leader}</span>
                <span className="text-white/60 ml-1.5">{l.title}</span>
              </span>
            ))}
          </FitText>
        </div>
      )}
      {refs.length > 0 && (
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-black uppercase tracking-widest text-white/40 shrink-0"
                style={{ fontSize: sz.head }}>Scripture</span>
          <FitText
            text={refs.join('   ·   ')}
            style={{ fontSize: sz.desc }}
            className="font-bold flex-1"
          >
            {refs.map((r, i) => (
              <span key={i}>
                {i > 0 && <span className="text-white/25 mx-2">·</span>}
                <span className={SCRIPTURE_PILL}>{r}</span>
              </span>
            ))}
          </FitText>
        </div>
      )}
    </div>
  );
}

function ChecksStrip({ plan, sz }: { plan: MeetingPlan; sz: Size }) {
  const checks = checksFor(plan);
  if (!checks.length) return null;
  return (
    <div className="mx-2 mt-2 flex flex-wrap items-center gap-1.5">
      <span className="font-black uppercase tracking-widest text-[#E5B429]"
            style={{ fontSize: sz.head }}>Check</span>
      {checks.map((c) => (
        <Chip key={c} tone="warn" size={sz.head}>{c}</Chip>
      ))}
    </div>
  );
}

// ─── Run-sheet rows ───────────────────────────────────────────────────────────
// Every row in a column — the heading strip included — is laid out on the same
// fixed track list, so the service-time cells stack into real columns. That is
// what makes a missing service readable at a glance instead of something you
// have to read a sentence to discover.

/** The heading strip: ITEM · KEY · one cell per service time · LENGTH. */
function ColumnHeadings({
  serviceTimes, showKey, showLength, template, sz,
}: {
  serviceTimes: MeetingServiceTime[];
  showKey: boolean;
  showLength: boolean;
  template: string;
  sz: Size;
}) {
  return (
    <div
      className="sticky top-0 z-10 grid items-end gap-x-2 px-2 pt-1 pb-1.5 bg-[#090C0F]
                 border-b-2 border-[#35E1E5]/40 font-black uppercase tracking-widest"
      style={{ gridTemplateColumns: template, fontSize: sz.head }}
    >
      <div className="text-white/40">Item</div>
      {showKey && <div className="text-white/40 text-center">Key</div>}
      {serviceTimes.map((t) => (
        <div
          key={t.id}
          className="text-center text-[#35E1E5] rounded-t bg-[#35E1E5]/10 py-0.5 tracking-normal"
          style={{ fontSize: sz.headTime }}
        >
          {shortClock(t.startsAt)}
        </div>
      ))}
      {showLength && <div className="text-white/40 text-right">Len</div>}
    </div>
  );
}

/** Headers are PCO's own section breaks — rendered as dividers, not as content. */
function HeaderRow({ item, sz }: { item: MeetingItem; sz: Size }) {
  return (
    <div className="mt-4 first:mt-0 mb-1.5 flex items-center gap-3">
      <div className="h-1 w-6 bg-[#E5B429] shrink-0" />
      <FitText
        text={item.title}
        style={{ fontSize: sz.section }}
        className="font-black uppercase tracking-widest text-[#E5B429] font-larken leading-none"
      />
      <div className="flex-1 h-px bg-[#E5B429]/30 shrink-0" />
    </div>
  );
}

/**
 * One service-time cell. Included is the norm and stays quiet; left out is the
 * thing the meeting exists to catch, so it gets a solid amber block.
 */
function ServiceCell({ included, sz }: { included: boolean; sz: Size }) {
  return (
    <div
      className={`rounded flex items-center justify-center font-black ${
        included
          ? 'bg-[#35E1E5]/12 border border-[#35E1E5]/35 text-[#35E1E5]'
          : 'bg-[#E5B429] border border-[#E5B429] text-black'
      }`}
      style={{ height: sz.cellH, fontSize: sz.cellText }}
    >
      {included ? '✓' : '✕'}
    </div>
  );
}

function ItemRow({
  item, serviceTimes, showKey, template, sz, cfg,
}: {
  item: MeetingItem;
  serviceTimes: MeetingServiceTime[];
  showKey: boolean;
  template: string;
  sz: Size;
  cfg: ProductionMeetingUiConfig;
}) {
  const isSong = item.type === 'song';
  const inAll = serviceTimes.length > 0 && item.serviceTimeIds.length === serviceTimes.length;
  // Each line of the description is its own single line on screen: "Additional
  // Seating: Colin Lead" stays one line and shrinks if it has to, rather than
  // wrapping into a paragraph that has to be read rather than scanned.
  const descLines = cfg.showDescriptions ? descriptionLines(item.description) : [];

  return (
    <div
      className={`rounded-lg border-2 mb-1.5 ${
        isSong ? 'bg-[#225262]/35 border-[#35E1E5]/35' : 'bg-[#10313A]/45 border-[#225262]/50'
      } ${inAll ? '' : 'ring-2 ring-[#E5B429]/50'}`}
    >
      {/* The uniform row: one line, always the same shape. */}
      <div
        className="grid items-center gap-x-2 px-2"
        style={{ gridTemplateColumns: template, paddingTop: sz.padY, paddingBottom: sz.padY }}
      >
        <FitText
          text={item.title}
          min={cfg.minShrink}
          style={{ fontSize: sz.title }}
          className="font-black uppercase text-white leading-none"
        />

        {showKey && (
          <div
            className="font-black text-[#E5B429] text-center leading-none"
            style={{ fontSize: sz.keyText }}
          >
            {item.keyName}
          </div>
        )}

        {serviceTimes.map((t) => (
          <ServiceCell key={t.id} included={item.serviceTimeIds.includes(t.id)} sz={sz} />
        ))}

        {cfg.showLength && (
          <div
            className="font-bold font-mono tabular-nums text-white/55 text-right leading-none"
            style={{ fontSize: sz.lenText }}
          >
            {duration(item.lengthSec)}
          </div>
        )}
      </div>

      {/* What the board knows from elsewhere. Absent when there's nothing to say. */}
      <MetaLine item={item} sz={sz} cfg={cfg} />

      {/* Description, clearly fenced off from the row above it, one line each. */}
      {descLines.length > 0 && (
        <div className="px-2 pb-2 pt-0.5">
          <div className="border-l-4 border-[#35E1E5]/45 bg-black/30 rounded-r pl-2 pr-2 py-1">
            {descLines.map((line, i) => (
              <FitText
                key={i}
                text={line.label ? `${line.label}: ${line.value}`.trim() : line.value}
                min={cfg.minShrink}
                style={{ fontSize: sz.desc }}
                className="font-bold text-white/90 leading-[1.5] border-t border-white/10
                           first:border-t-0 pt-1 first:pt-0 mt-1 first:mt-0"
              >
                {line.label && (
                  <span className="font-black uppercase tracking-wide text-white/45 mr-2">
                    {line.label}:
                  </span>
                )}
                {/*
                  "Lead: Colin" puts the cue in the label, so the name after it
                  is the lead even though it carries no keyword of its own.
                */}
                {line.label && LEAD_LABEL.test(line.label) && line.value ? (
                  <span className={LEAD_PILL}>{line.value}</span>
                ) : (
                  highlight(line.value)
                )}
              </FitText>
            ))}
          </div>
        </div>
      )}

      {/* Categorised PCO notes — off by default, for the weeks the tech team
          wants their own lane on screen. */}
      {cfg.showNotes && item.notes.length > 0 && (
        <div className="px-2 pb-2 flex flex-col gap-1">
          {item.notes.map((n, i) => (
            <div key={i} className="flex items-baseline gap-2 min-w-0">
              <span
                className="font-black uppercase tracking-wider text-[#35E1E5]/75 shrink-0"
                style={{ fontSize: sz.head }}
              >
                {n.category}
              </span>
              <FitText
                text={n.content.replace(/\s*\n\s*/g, ' · ')}
                min={cfg.minShrink}
                style={{ fontSize: sz.desc }}
                className="font-bold text-white/80 flex-1"
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The chip line: change flags, who leads, what it actually ran, last played. */
function MetaLine({ item, sz, cfg }: {
  item: MeetingItem;
  sz: Size;
  cfg: ProductionMeetingUiConfig;
}) {
  const showChange = cfg.showChanges && (item.isNew || item.edited);
  const ran = cfg.showActuals && typeof item.actualSec === 'number' ? item.actualSec : null;
  const last = cfg.showLastPlayed && item.lastPlayed ? item.lastPlayed : '';
  if (!showChange && !item.leader && ran === null && !last) return null;

  return (
    <div className="px-2 pb-1.5 flex flex-wrap items-center gap-1.5">
      {cfg.showChanges && item.isNew && <Chip tone="warn" size={sz.head}>New</Chip>}
      {cfg.showChanges && !item.isNew && item.edited && (
        <Chip tone="over" size={sz.head}>Edited</Chip>
      )}
      {item.leader && (
        <Chip tone="lead" size={sz.head}>
          {item.leaderRole ? `${item.leader} · ${item.leaderRole}` : item.leader}
        </Chip>
      )}
      {item.additionalSeatingLeader && (
        <Chip tone="under" size={sz.head}>AS · {item.additionalSeatingLeader}</Chip>
      )}
      {ran !== null && (
        <Chip tone={item.lengthSec && ran > item.lengthSec ? 'over' : 'under'} size={sz.head}>
          Ran {duration(ran) || '0:00'}
          {item.lengthSec ? ` ${delta(ran, item.lengthSec)}` : ''}
        </Chip>
      )}
      {last && <Chip tone="quiet" size={sz.head}>Last {last}</Chip>}
    </div>
  );
}

// ─── Team panel ───────────────────────────────────────────────────────────────
// Rosters, declines and blockouts cost the Matrix dozens of PCO calls a minute.
// This reads the mirror it writes to disk, so the panel is free.
//
// Every team this church staffs gets a card, in the same order, every week —
// present or not. An empty Orchestra card is information: it says nobody is on
// it, which a panel that simply omitted empty teams would hide. Each team keeps
// its own colour so the eye finds a section by hue rather than by reading.
//
// Which teams appear is a saved setting (cfg.hiddenTeams), ticked in the gear
// panel: a meeting that never discusses Safety can have the room back, but the
// card has to be turned off on purpose rather than vanishing on its own.

interface TeamCard {
  key: string;
  label: string;
  /** The team's colour: solid on the header, tinted behind the names. */
  hue: string;
}

const TEAM_CARDS: TeamCard[] = [
  { key: 'vocalists',         label: 'Vocalists',    hue: '#E5B429' },
  { key: 'rhythm',            label: 'Band',         hue: '#4B9BFF' },
  { key: 'orchestra',         label: 'Orchestra',    hue: '#A78BFA' },
  { key: 'tech',              label: 'Tech',         hue: '#4ADE80' },
  { key: 'safety',            label: 'Safety',       hue: '#FB7185' },
  { key: 'additionalSeating', label: 'Add. Seating', hue: '#35E1E5' },
];

/**
 * "Holly Zerwig" → "Holly Z." — every name the same shape, so a card of them
 * reads as a column rather than a ragged list. A single-word name is left alone.
 */
function shortName(full: string): string {
  const parts = (full || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] ?? '';
  const last = parts[parts.length - 1];
  return `${parts[0]} ${last[0].toUpperCase()}.`;
}

/** Team colours are data, so they can't be Tailwind classes. */
function tint(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/**
 * C confirmed · U asked but no answer yet · D declined.
 *
 * Deliberately not colour-coded: the card is already carrying a colour for the
 * team, and a second colour system on top of it would fight for the same eye.
 */
function statusStyle(status: string): string {
  if (status === 'D') return 'line-through opacity-45';
  if (status === 'U') return 'italic opacity-70';
  return '';
}

function TeamPanel({ plan, syncedAt, sz, hiddenTeams = [] }: {
  plan: MeetingPlan;
  syncedAt: string;
  sz: Size;
  /** Team keys ticked off in the gear panel. */
  hiddenTeams?: string[];
}) {
  const teams = (plan.teams ?? {}) as Record<string, TeamCategory | undefined>;
  const cards = TEAM_CARDS.filter((t) => !hiddenTeams.includes(t.key));
  const declined = plan.declined ?? [];
  const blockouts = plan.blockouts ?? [];
  // Collapsed sections are a per-screen preference, not a saved setting: the TV
  // and the laptop driving it want different things out of the same board.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  return (
    <div className="flex flex-col min-h-0 border-l-2 border-[#225262]/60 bg-[#0B1418]">
      {/* Header */}
      <div className="shrink-0 flex items-baseline justify-between gap-2 px-2 py-1
                      border-b-2 border-[#35E1E5]/25 bg-[#090C0F]">
        <span className="font-black uppercase tracking-widest text-[#35E1E5]"
              style={{ fontSize: sz.headTime }}>
          Team
        </span>
        <span className="font-bold text-white/35" style={{ fontSize: sz.head }}>
          {syncedAt ? `Matrix ${clock(syncedAt)}` : 'Matrix has not run yet'}
        </span>
      </div>

      {/* The two things that need chasing, above the roster and never scrolled
          past — they are the reason anyone opens this panel mid-meeting. */}
      <div className="shrink-0 border-b-2 border-[#E5B429]/40">
        {([
          {
            label: 'Declined',
            names: declined.map((d) => {
              const slot = slotLabel(d.position);
              return slot ? `${d.name} · ${slot}` : d.name;
            }),
            tone: 'warn' as const,
          },
          { label: 'Blocked Out', names: blockouts, tone: 'over' as const },
        ]).map(({ label, names, tone }) => {
          const isShut = !!collapsed[label];
          return (
            <div key={label} className="border-b border-white/10 last:border-b-0">
              {/* The whole header is the toggle. The count rides on it, so a
                  collapsed section still says there is something to chase —
                  hiding the names must never hide the fact. */}
              <button
                type="button"
                onClick={() => setCollapsed((c) => ({ ...c, [label]: !c[label] }))}
                aria-expanded={!isShut}
                title={isShut ? `Show ${label.toLowerCase()}` : `Hide ${label.toLowerCase()}`}
                className="w-full px-2 py-1.5 flex items-center gap-1.5 text-left
                           hover:bg-white/5 transition-colors"
              >
                <span className="text-[#E5B429]/70 leading-none w-3 shrink-0"
                      style={{ fontSize: sz.head }}>
                  {isShut ? '▸' : '▾'}
                </span>
                <span className="font-black uppercase tracking-widest text-[#E5B429] leading-none"
                      style={{ fontSize: sz.head }}>
                  {label}
                </span>
                {names.length > 0 && (
                  <span className="font-black text-black bg-[#E5B429] rounded px-1.5 leading-none
                                   tabular-nums"
                        style={{ fontSize: sz.head }}>
                    {names.length}
                  </span>
                )}
              </button>

              {!isShut && (
                <div className="px-2 pb-1.5 pl-[calc(0.5rem+0.75rem+0.375rem)]">
                  {names.length === 0 ? (
                    <div className="font-bold text-white/20" style={{ fontSize: sz.teamText }}>
                      None
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {names.map((n) => <Chip key={n} tone={tone} size={sz.teamText}>{n}</Chip>)}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {/* One card per team, always all of them, always in this order. */}
      <div
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-2 grid gap-2 content-start"
        style={{
          // min(100%, …) matters: at a large text size the ideal card is wider
          // than the panel, and an unclamped minmax makes the track overflow
          // instead of falling back to a single column.
          gridTemplateColumns:
            `repeat(auto-fill, minmax(min(100%, ${Math.round(sz.teamText * 11)}px), 1fr))`,
        }}
      >
        {cards.length === 0 && (
          <div className="font-bold text-white/25" style={{ fontSize: sz.teamText }}>
            No teams selected — tick them back on under Display.
          </div>
        )}
        {cards.map(({ key, label, hue }) => {
          const members = teams[key]?.members ?? [];
          return (
            <div
              key={key}
              className="rounded-lg overflow-hidden border self-start min-w-0"
              style={{ borderColor: tint(hue, 0.55), background: tint(hue, 0.11) }}
            >
              <div
                className="px-2 py-0.5 flex items-baseline justify-between gap-2"
                style={{ background: hue }}
              >
                <span className="font-black uppercase tracking-widest text-black leading-tight truncate"
                      style={{ fontSize: sz.head }}>
                  {label}
                </span>
                <span className="font-black text-black/55 tabular-nums leading-tight"
                      style={{ fontSize: sz.head }}>
                  {members.length || ''}
                </span>
              </div>

              <div className="px-2 py-1 flex flex-col gap-0.5 min-w-0">
                {members.length === 0 ? (
                  <span className="font-bold text-white/25" style={{ fontSize: sz.teamText }}>
                    —
                  </span>
                ) : (
                  members.map((m, i) => (
                    <div
                      key={m.id || i}
                      className={`flex items-baseline justify-between gap-2 min-w-0
                                  ${statusStyle(m.status)}`}
                    >
                      <span
                        className="font-bold text-white/90 leading-tight truncate"
                        style={{ fontSize: sz.teamText }}
                        title={m.name}
                      >
                        {shortName(m.name)}
                      </span>
                      <span
                        className="font-black text-white/40 leading-tight shrink-0 tabular-nums"
                        style={{ fontSize: Math.round(sz.teamText * 0.82) }}
                      >
                        {slotLabel(m.position)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>

    </div>
  );
}

// ─── Plan column ──────────────────────────────────────────────────────────────

function PlanColumn({
  plan, cfg, teamsSyncedAt = '', splitTeams = false, expanded = false, onExpand, onClose,
}: {
  plan: MeetingPlan;
  cfg: ProductionMeetingUiConfig;
  /** When the Matrix last mirrored the roster shown in the team panel. */
  teamsSyncedAt?: string;
  /** Give the team panel its own half of this column. */
  splitTeams?: boolean;
  expanded?: boolean;
  onExpand?: () => void;
  onClose?: () => void;
}) {
  const isPast = plan.slot === 'previous';
  const sz = sizesFor(cfg, expanded);
  // The key column is only worth its width when this plan actually has keys.
  const showKey = cfg.showKey && plan.items.some((i) => i.keyName);
  const template = gridTemplate(sz, plan.serviceTimes.length, showKey, cfg.showLength);

  const headerTone = isPast
    ? 'bg-[#225262]/60 border-[#225262] text-white/75'
    : 'bg-[#35E1E5] border-[#35E1E5] text-black';

  const heading = (
    <>
      <div className="flex items-baseline justify-between gap-2">
        <h2
          className="font-black uppercase tracking-wide font-larken leading-tight shrink-0"
          style={{ fontSize: sz.slotLabel }}
        >
          {plan.slotLabel}
        </h2>
        <span className="font-black shrink-0" style={{ fontSize: sz.dates }}>
          {plan.dates}
        </span>
      </div>
      <div className="flex items-baseline justify-between gap-3">
        <FitText
          text={[plan.series, plan.title].filter(Boolean).join(' · ') || '—'}
          min={cfg.minShrink}
          style={{ fontSize: sz.series }}
          className="font-bold opacity-80 leading-tight flex-1"
        />
        {plan.exists && (
          <span
            className="font-black opacity-80 shrink-0 tabular-nums"
            style={{ fontSize: sz.series }}
          >
            {totalMinutes(plan.totalLengthSec)}
            {/* What it really took, when the Live operator ran it. */}
            {cfg.showActuals && typeof plan.actualTotalSec === 'number' && (
              <span className="ml-2">
                · ran {totalMinutes(plan.actualTotalSec)}
                {plan.totalLengthSec
                  ? ` (${delta(plan.actualTotalSec, plan.totalLengthSec).replace(/:\d\d$/, 'm')})`
                  : ''}
              </span>
            )}
          </span>
        )}
      </div>
    </>
  );

  return (
    <div
      className={`flex flex-col min-h-0 rounded-xl border-2 border-[#225262]/50 bg-[#10313A]/25
                  overflow-hidden ${expanded ? 'flex-1' : ''}`}
    >
      {/* Column header — the whole thing is the expand target when collapsed. */}
      {expanded ? (
        <div className={`px-4 py-2 shrink-0 border-b-2 relative ${headerTone}`}>
          <div className="pr-16">{heading}</div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close full screen"
            className="absolute top-2 right-3 w-12 h-12 rounded-lg bg-black/25 hover:bg-black/50
                       text-current text-[30px] font-black leading-none flex items-center justify-center transition-colors"
          >
            ✕
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={onExpand}
          title="Click to open full screen"
          className={`px-3 py-1.5 shrink-0 border-b-2 text-left w-full relative
                      hover:brightness-110 transition-[filter] cursor-pointer ${headerTone}`}
        >
          <div className="pr-6">{heading}</div>
          <span className="absolute top-1.5 right-2 text-[15px] font-black opacity-50 leading-none">⤢</span>
        </button>
      )}

      {/* Body: run sheet alone, or run sheet | team panel side by side. */}
      <div
        className={splitTeams ? 'flex-1 min-h-0 grid' : 'flex-1 min-h-0 flex flex-col'}
        style={
          splitTeams
            ? {
                gridTemplateColumns: `minmax(0, 1fr) ${cfg.teamsWidthPct}%`,
                // Without this the auto row sizes to its content and the two
                // halves push past the bottom of the screen instead of scrolling.
                gridTemplateRows: 'minmax(0, 1fr)',
              }
            : undefined
        }
      >
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-2">
        {!plan.exists ? (
          <div className="m-2 bg-[#E5B429] text-black p-3 rounded font-black text-[22px] text-center uppercase">
            {plan.error ?? 'No Plan'}
          </div>
        ) : plan.items.length === 0 ? (
          <div className="m-2 bg-[#E5B429] text-black p-3 rounded font-black text-[22px] text-center uppercase">
            Blank
          </div>
        ) : (
          <>
            <ColumnHeadings
              serviceTimes={plan.serviceTimes}
              showKey={showKey}
              showLength={cfg.showLength}
              template={template}
              sz={sz}
            />
            {cfg.showChecks && <ChecksStrip plan={plan} sz={sz} />}
            {cfg.showDigest && <DigestStrip plan={plan} sz={sz} />}
            <div className="px-2 pt-2">
              {plan.items.map((item) =>
                item.type === 'header' ? (
                  <HeaderRow key={item.id} item={item} sz={sz} />
                ) : (
                  <ItemRow
                    key={item.id}
                    item={item}
                    serviceTimes={plan.serviceTimes}
                    showKey={showKey}
                    template={template}
                    sz={sz}
                    cfg={cfg}
                  />
                ),
              )}
            </div>
          </>
        )}
      </div>

        {splitTeams && (
          <TeamPanel plan={plan} syncedAt={teamsSyncedAt} sz={sz} hiddenTeams={cfg.hiddenTeams} />
        )}
      </div>
    </div>
  );
}

// ─── Specials sidebar ─────────────────────────────────────────────────────────
// Titles only, by request — the run sheet detail belongs on the Worship Center
// columns.

function SpecialsColumn({ specials }: { specials: SpecialPlan[] }) {
  return (
    <div className="flex flex-col min-h-0 gap-2 overflow-y-auto overflow-x-hidden">
      {specials.map((sp) => (
        <div
          key={sp.id}
          className="flex flex-col p-2 rounded-lg border-2 bg-[#10313A]/60 border-[#225262]/50 shrink-0"
        >
          <div className="flex justify-between items-baseline gap-2 mb-1.5 border-b border-[#35E1E5]/30 pb-1">
            <FitText
              text={sp.label}
              className="text-[18px] font-black uppercase text-[#35E1E5] tracking-wide leading-none flex-1"
            />
            <span className="text-[18px] font-black text-[#35E1E5] shrink-0">{sp.date || 'TBD'}</span>
          </div>
          <div className="flex flex-col gap-1">
            {!sp.exists ? (
              <div className="bg-[#E5B429] text-black p-1.5 rounded font-black text-[17px] text-center uppercase">
                No Plan
              </div>
            ) : !sp.items?.length ? (
              <div className="bg-[#E5B429] text-black p-1.5 rounded font-black text-[17px] text-center uppercase">
                Blank
              </div>
            ) : (
              sp.items.map((item, j) =>
                item.type === 'header' ? (
                  <div
                    key={j}
                    className="text-[13px] font-black text-[#E5B429] uppercase mt-2 mb-0.5 border-b border-white/10 pb-0.5 tracking-widest"
                  >
                    {item.title || 'Untitled Header'}
                  </div>
                ) : (
                  <FitText
                    key={j}
                    text={item.title?.toUpperCase() || 'UNTITLED'}
                    className="text-[16px] font-bold px-2 py-1 rounded border border-blue-900/30 bg-[#225262]/50 text-white leading-tight"
                  />
                ),
              )
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Settings panel ───────────────────────────────────────────────────────────
// Deliberately on the board rather than only on /config: the person who needs
// the text bigger is the person standing in front of the screen, mid-meeting.
// It writes to the same ui-config.json the /config page uses.

function Row({ label, hint, children }: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1 py-2 border-b border-white/10 last:border-b-0">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[15px] font-bold text-white/85">{label}</span>
        {hint && <span className="text-[13px] font-mono tabular-nums text-[#35E1E5]">{hint}</span>}
      </div>
      {children}
    </label>
  );
}

function Slider({
  label, value, min, max, step, onChange, format,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}) {
  return (
    <Row label={label} hint={format ? format(value) : String(value)}>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="w-full accent-[#35E1E5]"
      />
    </Row>
  );
}

function Toggle({ label, value, onChange }: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Row label={label}>
      <div className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={value}
          onChange={(e) => onChange(e.target.checked)}
          className="w-5 h-5 accent-[#35E1E5]"
        />
        <span className="text-[14px] font-bold text-white/45 uppercase tracking-wide">
          {value ? 'Shown' : 'Hidden'}
        </span>
      </div>
    </Row>
  );
}

/**
 * Which team cards the side panel carries. Its own control rather than ten more
 * Toggle rows: these six are one decision made together, and seeing them in a
 * grid is how you notice Orchestra is still on.
 *
 * Row is a <label>, so this can't be built on it — a label nested in a label
 * makes every tick toggle the outer one.
 */
function TeamChecks({ hidden, onChange }: {
  hidden: string[];
  onChange: (next: string[]) => void;
}) {
  const shown = TEAM_CARDS.filter((t) => !hidden.includes(t.key)).length;

  const toggle = (key: string) =>
    onChange(hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key]);

  return (
    <div className="flex flex-col gap-1 py-2 border-b border-white/10">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[15px] font-bold text-white/85">Teams in panel</span>
        <span className="text-[13px] font-mono tabular-nums text-[#35E1E5]">
          {shown} of {TEAM_CARDS.length}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-0.5">
        {TEAM_CARDS.map(({ key, label, hue }) => (
          <label key={key} className="flex items-center gap-2 py-1 cursor-pointer min-w-0">
            <input
              type="checkbox"
              checked={!hidden.includes(key)}
              onChange={() => toggle(key)}
              className="w-4 h-4 shrink-0"
              style={{ accentColor: hue }}
            />
            <span className="text-[14px] font-bold text-white/70 truncate">{label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

function SettingsPanel({
  cfg, onPatch, onReset, onClose, saving,
}: {
  cfg: ProductionMeetingUiConfig;
  onPatch: (patch: Partial<ProductionMeetingUiConfig>) => void;
  onReset: () => void;
  onClose: () => void;
  saving: boolean;
}) {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const px = (v: number) => `${v}px`;

  return (
    <div className="fixed inset-0 z-[60] flex justify-end">
      {/* Click-off backdrop. The board stays visible so changes can be judged. */}
      <button
        type="button"
        aria-label="Close display settings"
        onClick={onClose}
        className="absolute inset-0 bg-black/50 cursor-default"
      />
      <div className="relative w-[380px] max-w-full h-full bg-[#0C1216] border-l-2 border-[#35E1E5]/40
                      shadow-2xl flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b-2 border-[#35E1E5]/30 shrink-0">
          <h2 className="text-[22px] font-black uppercase tracking-wide font-larken text-[#35E1E5] leading-none">
            Display
          </h2>
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-bold uppercase tracking-wide text-white/35">
              {saving ? 'Saving…' : 'Saved'}
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close display settings"
              className="w-9 h-9 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[20px]
                         font-black leading-none flex items-center justify-center transition-colors"
            >
              ✕
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-2">
          <p className="text-[13px] text-white/40 leading-snug py-2">
            Applies to every browser showing this board, and saves with the rest of the
            app&apos;s display settings.
          </p>

          <Slider label="Overall text size" value={cfg.textScale} min={0.6} max={2} step={0.05}
                  onChange={(v) => onPatch({ textScale: v })} format={pct} />
          <Slider label="Full-screen boost" value={cfg.expandedScale} min={1} max={2.5} step={0.05}
                  onChange={(v) => onPatch({ expandedScale: v })} format={pct} />
          <Slider label="Item title" value={cfg.titlePx} min={12} max={40} step={1}
                  onChange={(v) => onPatch({ titlePx: v })} format={px} />
          <Slider label="Description" value={cfg.descPx} min={10} max={34} step={1}
                  onChange={(v) => onPatch({ descPx: v })} format={px} />
          <Slider label="Section header" value={cfg.sectionPx} min={12} max={40} step={1}
                  onChange={(v) => onPatch({ sectionPx: v })} format={px} />
          <Slider label="Service column width" value={cfg.timeColPx} min={36} max={120} step={2}
                  onChange={(v) => onPatch({ timeColPx: v })} format={px} />
          <Slider label="Row spacing" value={cfg.density} min={0.4} max={2.5} step={0.1}
                  onChange={(v) => onPatch({ density: v })} format={pct} />
          <Slider label="Shrink long text to" value={cfg.minShrink} min={0.3} max={1} step={0.05}
                  onChange={(v) => onPatch({ minShrink: v })} format={pct} />
          <Slider label="Specials rail width" value={cfg.specialsWidth} min={0.3} max={1.2} step={0.05}
                  onChange={(v) => onPatch({ specialsWidth: v })} format={pct} />

          <Row label="Weeks on screen">
            <div className="grid grid-cols-3 gap-1">
              {([
                ['lastAndThis', 'Last + This'],
                ['all', 'All three'],
                ['thisAndNext', 'This + Next'],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onPatch({ visibleWeeks: id })}
                  className={`py-1.5 rounded text-[13px] font-black uppercase tracking-wide
                              transition-colors ${
                    cfg.visibleWeeks === id
                      ? 'bg-[#35E1E5] text-black'
                      : 'bg-white/10 text-white/60 hover:bg-white/20'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </Row>

          <Toggle label="Key column" value={cfg.showKey}
                  onChange={(v) => onPatch({ showKey: v })} />
          <Toggle label="Length column" value={cfg.showLength}
                  onChange={(v) => onPatch({ showLength: v })} />
          <Toggle label="Item descriptions" value={cfg.showDescriptions}
                  onChange={(v) => onPatch({ showDescriptions: v })} />
          <Toggle label="Specials rail" value={cfg.showSpecials}
                  onChange={(v) => onPatch({ showSpecials: v })} />
          <Toggle label="Leads & scripture digest" value={cfg.showDigest}
                  onChange={(v) => onPatch({ showDigest: v })} />
          <Toggle label="Needs-attention checks" value={cfg.showChecks}
                  onChange={(v) => onPatch({ showChecks: v })} />
          <Toggle label="New / edited flags" value={cfg.showChanges}
                  onChange={(v) => onPatch({ showChanges: v })} />
          <Toggle label="What it actually ran" value={cfg.showActuals}
                  onChange={(v) => onPatch({ showActuals: v })} />
          <Toggle label="Song last played" value={cfg.showLastPlayed}
                  onChange={(v) => onPatch({ showLastPlayed: v })} />
          <Toggle label="PCO notes (FOH, lights…)" value={cfg.showNotes}
                  onChange={(v) => onPatch({ showNotes: v })} />
          <Toggle label="Team, declines & blockouts" value={cfg.showTeams}
                  onChange={(v) => onPatch({ showTeams: v })} />
          <TeamChecks hidden={cfg.hiddenTeams}
                      onChange={(v) => onPatch({ hiddenTeams: v })} />
          <Slider label="Team panel width" value={cfg.teamsWidthPct} min={20} max={70} step={1}
                  onChange={(v) => onPatch({ teamsWidthPct: v })} format={(v) => `${v}%`} />
          <Slider label="Team member text" value={cfg.teamTextPx} min={8} max={30} step={1}
                  onChange={(v) => onPatch({ teamTextPx: v })} format={(v) => `${v}px`} />
        </div>

        <div className="px-4 py-3 border-t border-white/10 shrink-0">
          <button
            type="button"
            onClick={onReset}
            className="w-full py-2 rounded-lg text-[16px] font-black uppercase tracking-wide
                       border-2 border-[#E5B429] text-[#E5B429] hover:bg-[#E5B429] hover:text-black
                       transition-colors"
          >
            Reset to defaults
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Board ────────────────────────────────────────────────────────────────────

export default function ProductionMeetingClient({
  initialData,
  initialError,
  initialUiConfig,
}: {
  initialData: ProductionMeetingData | null;
  initialError: string | null;
  initialUiConfig: UiConfig;
}) {
  const [data, setData] = useState<ProductionMeetingData | null>(initialData);
  const [error, setError] = useState<string | null>(initialError);
  const [isSyncing, setIsSyncing] = useState(false);
  /** Which plan is blown up to the full screen, if any. */
  const [expandedSlot, setExpandedSlot] = useState<MeetingSlot | null>(null);
  /** Whole UI config — the save action writes the file as one object. */
  const [uiConfig, setUiConfig] = useState<UiConfig>(initialUiConfig);
  const [showSettings, setShowSettings] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const cfg = uiConfig.productionMeeting;

  const sync = useCallback(async (force: boolean) => {
    setIsSyncing(true);
    try {
      const fresh = await fetchProductionMeeting(force);
      // A rate-limited sync comes back as run sheets full of error cards. The
      // saved plans already on screen are worth far more than that, so a failed
      // refresh says so in the banner and leaves the board alone.
      const failures = [...new Set(fresh.plans.map((p) => p.error).filter(Boolean))];
      if (failures.length && data?.fetchedAt) {
        setError(`Sync failed — showing the last good sync. ${failures.join(' · ')}`);
        return;
      }
      setData(fresh);
      setError(failures.length ? failures.join(' · ') : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed');
    } finally {
      setIsSyncing(false);
    }
  }, [data]);

  // Only runs if the server render couldn't read the saved run sheet. This is a
  // disk read, not a PCO call — nothing on this page reaches Planning Center
  // except the SYNC button.
  useEffect(() => {
    if (initialData) return;
    let alive = true;
    void (async () => {
      try {
        const fresh = await fetchProductionMeeting(false);
        if (alive) { setData(fresh); setError(null); }
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : 'Could not reach Planning Center');
      }
    })();
    return () => { alive = false; };
  }, [initialData]);

  // Escape closes whatever is open on top — the settings drawer first, then a
  // full-screen plan. The X on each is the obvious way out; this is for whoever
  // reaches for the keyboard.
  useEffect(() => {
    if (!expandedSlot && !showSettings) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showSettings) setShowSettings(false);
      else setExpandedSlot(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expandedSlot, showSettings]);

  // Debounced write of the display settings. Dragging a slider repaints the
  // board on every frame but only writes the file once the hand comes off.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const patchConfig = useCallback((patch: Partial<ProductionMeetingUiConfig>) => {
    const next: UiConfig = {
      ...uiConfig,
      productionMeeting: { ...uiConfig.productionMeeting, ...patch },
    };
    setUiConfig(next);
    setSavingConfig(true);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      void saveUiConfigAction(next)
        .then((r) => { if (!r.success) setError(r.error ?? 'Could not save display settings'); })
        .finally(() => setSavingConfig(false));
    }, 400);
  }, [uiConfig]);

  const resetConfig = useCallback(() => {
    setSavingConfig(true);
    void resetUiConfigAction('productionMeeting')
      .then((r) => {
        if (r.success && r.config) setUiConfig(r.config);
        else setError(r.error ?? 'Could not reset display settings');
      })
      .finally(() => setSavingConfig(false));
  }, []);

  // Another browser editing the config — /config, or a second person on this
  // board — lands here. Our own in-flight save is ignored so a slider doesn't
  // fight the echo of its own write.
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    void (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('config:update', (incoming: UiConfig) => {
        if (saveTimer.current || !incoming?.productionMeeting) return;
        setUiConfig(incoming);
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  const allPlans = data?.plans ?? [];
  // Dropping a column is how the room gets wider text without shrinking anything.
  const hidden: Record<string, MeetingSlot | null> = {
    all: null, lastAndThis: 'next', thisAndNext: 'previous',
  };
  const plans = allPlans.filter((p) => p.slot !== hidden[cfg.visibleWeeks]);
  // Two weeks on screen leaves each column room for its own team panel; three
  // across does not, so there the roster waits for the full-screen view.
  const splitTeams = cfg.showTeams && plans.length <= 2;
  const expandedPlan = allPlans.find((p) => p.slot === expandedSlot) ?? null;

  return (
    <div className="flex-1 min-h-0 bg-[#090C0F] text-white font-poppins flex flex-col p-3 gap-2">
      <style>{`
        .font-larken { font-family: var(--font-larken), serif; }
        .font-poppins { font-family: var(--font-poppins), sans-serif; }
      `}</style>

      {/* Title bar */}
      <div className="shrink-0 flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-baseline gap-4 flex-wrap">
          <h1 className="text-[32px] font-black uppercase tracking-wide font-larken text-[#35E1E5] leading-none">
            Production Meeting
          </h1>
          <span className="text-[18px] font-bold text-white/45">Worship Center</span>
          {/* Reading key — the board is read by people who never touch PCO. */}
          <span className="flex items-center gap-2 text-[14px] font-bold text-white/45 uppercase tracking-wide">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded bg-[#35E1E5]/12 border border-[#35E1E5]/35 text-[#35E1E5] font-black">
              ✓
            </span>
            In that service
            <span className="inline-flex items-center justify-center w-6 h-6 rounded bg-[#E5B429] text-black font-black ml-2">
              ✕
            </span>
            Left out
            <span className="ml-2 rounded px-1.5 py-px bg-[#35E1E5] text-black font-black normal-case">
              Lead
            </span>
            <span className="rounded px-1.5 py-px bg-[#E5B429]/20 text-[#E5B429] border border-[#E5B429]/50 font-black normal-case">
              Scripture
            </span>
          </span>
        </div>

        <div className="flex items-center gap-4">
          <span
            className={`text-[16px] font-bold tabular-nums ${
              data?.fetchedAt ? 'text-white/45' : 'text-[#E5B429]'
            }`}
          >
            {syncedLabel(data?.fetchedAt ?? '')}
          </span>
          <button
            type="button"
            onClick={() => setShowSettings(true)}
            title="Display settings — text size, columns"
            aria-label="Display settings"
            className="px-4 py-2 rounded-lg text-[20px] font-black leading-none border-2
                       border-[#35E1E5]/40 text-[#35E1E5] hover:bg-[#35E1E5] hover:text-black
                       transition-colors"
          >
            ⚙
          </button>
          <button
            type="button"
            onClick={() => void sync(true)}
            disabled={isSyncing}
            className="px-6 py-2 rounded-lg text-[20px] font-black uppercase tracking-wide bg-[#35E1E5] text-black
                       hover:bg-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {isSyncing ? 'Syncing…' : 'Sync'}
          </button>
        </div>
      </div>

      {error && (
        <div className="shrink-0 bg-[#E5B429] text-black px-3 py-2 rounded font-black text-[18px] uppercase">
          {error}
        </div>
      )}

      {/* Three plan columns + specials rail */}
      {!data ? (
        <div className="flex-1 flex items-center justify-center font-black animate-pulse uppercase text-[28px] font-larken text-[#35E1E5]">
          Loading…
        </div>
      ) : !data.fetchedAt ? (
        // Nothing saved yet. Three empty run sheets would read as "PCO has no
        // plans", which is a very different thing from "nobody has synced".
        <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center">
          <div className="text-[30px] font-black uppercase font-larken text-[#E5B429]">
            No run sheet saved yet
          </div>
          <div className="text-[20px] font-bold text-white/55 max-w-xl">
            This board reads the last synced plans off disk and never calls Planning Center on its
            own. Press SYNC to pull them for the first time.
          </div>
        </div>
      ) : (
        <div
          className="flex-1 grid gap-2 min-h-0"
          style={{
            gridTemplateColumns: `repeat(${plans.length}, minmax(0, 1fr))${
              cfg.showSpecials ? ` ${cfg.specialsWidth}fr` : ''
            }`,
          }}
        >
          {plans.map((plan) => (
            <PlanColumn
              key={plan.slot}
              plan={plan}
              cfg={cfg}
              teamsSyncedAt={data.teamsSyncedAt ?? ''}
              splitTeams={splitTeams}
              onExpand={() => setExpandedSlot(plan.slot)}
            />
          ))}
          {cfg.showSpecials && <SpecialsColumn specials={data.specials} />}
        </div>
      )}

      {/* One plan, full screen. Mounted fresh so its rows measure at full width. */}
      {expandedPlan && (
        <div className="fixed inset-0 z-50 bg-[#090C0F] p-3 flex flex-col">
          <PlanColumn
            plan={expandedPlan}
            cfg={cfg}
            teamsSyncedAt={data?.teamsSyncedAt ?? ''}
            splitTeams={cfg.showTeams}
            expanded
            onClose={() => setExpandedSlot(null)}
          />
        </div>
      )}

      {showSettings && (
        <SettingsPanel
          cfg={cfg}
          onPatch={patchConfig}
          onReset={resetConfig}
          onClose={() => setShowSettings(false)}
          saving={savingConfig}
        />
      )}
    </div>
  );
}
