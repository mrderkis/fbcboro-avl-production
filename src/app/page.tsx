export const dynamic = 'force-dynamic';

import Link from 'next/link';
import { readCurrentPlanMeta } from '@/lib/live/assemble';
import { SERVICE_TIMES } from '@/config/serviceTimes';
import { readDisplayConfig } from '@/lib/matrix-displays';

type NavLink = { href: string; label: string; desc: string };

// Navigation groups — every page in the app, organized for the hub. Custom
// Matrix displays (added from Matrix Admin) are appended to "Matrix" at
// request time, since they live in displays.json.
const NAV_GROUPS: { heading: string; links: NavLink[] }[] = [
  {
    heading: 'Live Service',
    links: [
      { href: '/live',            label: 'Live Operator',  desc: 'Run the service — cues, drift, skip, end' },
      { href: '/live/show',       label: 'Show View',      desc: 'Presenter screen — prev / now / next' },
      { href: '/live/plans',      label: 'Plans',          desc: 'Recorded services — times & history' },
      { href: '/live/demo',       label: 'Operator Demo',  desc: 'Practice run with a sample plan' },
      { href: '/live/show/demo',  label: 'Show View Demo', desc: 'Presenter screen with a sample plan' },
    ],
  },
  {
    heading: 'Sound',
    links: [
      { href: '/console-names', label: 'Console Names', desc: 'DM7 FOH / AFV, QL5 + receiver names — push direct' },
    ],
  },
  {
    heading: 'Mics & Monitors',
    links: [
      { href: '/micboard',              label: 'Micboard',             desc: 'Live mic control board' },
      { href: '/monitor1',              label: 'Monitor 1',            desc: 'Left screen — receiver HUD' },
      { href: '/monitor2',              label: 'Monitor 2',            desc: 'Right screen — HUD + plan' },
      { href: '/mic-check',             label: 'Mic Check (Stage)',    desc: 'Transparent — pops muted mics only' },
      { href: '/mic-check/prod',        label: 'Mic Board (Producer)', desc: 'All 16 mics — off / muted / live' },
      { href: '/mic-check/prod/top',    label: 'Mic Board — Top',      desc: 'Producer board, top-aligned' },
      { href: '/mic-check/prod/bottom', label: 'Mic Board — Bottom',   desc: 'Producer board, bottom-aligned' },
    ],
  },
  {
    heading: 'Stage Plot',
    links: [
      { href: '/stage-plot',       label: 'Stage Plot',    desc: 'Editor — positions & scenes' },
      { href: '/stage-plot-front', label: 'Stage (Front)', desc: 'Fullscreen kiosk' },
      { href: '/stage-plot-back',  label: 'Stage (Back)',  desc: 'Fullscreen kiosk (reversed)' },
    ],
  },
  {
    heading: 'Matrix',
    links: [
      { href: '/matrix',            label: 'Matrix',     desc: 'Roster + order of service' },
      { href: '/matrix/production', label: 'Production', desc: 'Production booth display' },
      { href: '/matrix/worship',    label: 'Worship',    desc: 'Green room display' },
      { href: '/matrix/broadcast',  label: 'Broadcast',  desc: 'Broadcast control display' },
      { href: '/matrix/last-week',  label: 'Last Week',  desc: 'Last Sunday — songs & who served' },
    ],
  },
  {
    heading: 'Planning',
    links: [
      { href: '/production-meeting', label: 'Production Meeting', desc: 'Run sheets — last, this & next week' },
    ],
  },
  {
    heading: 'Configuration',
    links: [
      { href: '/config',       label: 'Display Config', desc: 'Card sizes, image scale, live show' },
      { href: '/matrix/admin', label: 'Matrix Admin',   desc: 'Configure matrix displays' },
      { href: '/admin',        label: 'Admin',          desc: 'PCO + receiver settings' },
    ],
  },
];

const BUILT_IN_MATRIX = new Set(['production', 'worship', 'broadcast']);

/** NAV_GROUPS plus any custom Matrix displays from displays.json. */
async function navGroups(): Promise<typeof NAV_GROUPS> {
  const displays = await readDisplayConfig();
  const custom: NavLink[] = Object.values(displays)
    .filter((d) => d?.slug && !BUILT_IN_MATRIX.has(d.slug))
    .map((d) => ({ href: `/matrix/${d.slug}`, label: d.name || d.slug, desc: 'Custom matrix display' }));
  return NAV_GROUPS.map((g) => (g.heading === 'Matrix' ? { ...g, links: [...g.links, ...custom] } : g));
}

export default async function Home() {
  const [meta, groups] = await Promise.all([readCurrentPlanMeta(), navGroups()]);
  const planDate = meta.date ? new Date(meta.date) : null;
  const dateLabel = planDate && !Number.isNaN(planDate.getTime())
    ? planDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })
    : null;

  const sectionId = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  return (
    <div className="relative flex-1 min-h-screen bg-black text-white">
      {/* Blurred + darkened mosaic background (same art as the mic boards).
          Fixed to the viewport so a long scroll on a phone doesn't stretch (and
          re-blur) a page-tall image. */}
      <div className="fixed inset-0 overflow-hidden pointer-events-none" aria-hidden>
        <div
          className="absolute"
          style={{
            inset: '-40px',
            backgroundImage: "url('/background/LEFT SCREEN.png')",
            backgroundSize: 'cover',
            backgroundPosition: 'center',
            filter: 'blur(26px) brightness(0.35)',
            transform: 'scale(1.1)',
          }}
        />
        <div className="absolute inset-0 bg-black/45" />
      </div>

      {/* Content */}
      <main className="relative z-10 mx-auto max-w-5xl px-4 sm:px-6 pt-6 sm:pt-14 pb-[calc(2.5rem+env(safe-area-inset-bottom))] sm:pb-14 flex flex-col items-center">
        {/* Hero: badge + title + relevant data — compact on phones */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/FBC_BADGE_WHITE.png"
          alt="FBC badge"
          className="w-20 h-20 sm:w-52 sm:h-52 object-contain drop-shadow-[0_4px_24px_rgba(0,0,0,0.6)]"
        />
        <h1 className="mt-3 sm:mt-6 text-2xl sm:text-4xl font-bold tracking-tight text-center">Production Hub</h1>

        {/* Relevant data — current plan + service times */}
        <div className="mt-2 sm:mt-4 flex flex-col items-center gap-1 text-center">
          {meta.title && meta.title !== 'Service' && (
            <p className="text-base sm:text-xl text-zinc-200 font-medium leading-snug">{meta.title}</p>
          )}
          {dateLabel && <p className="text-sm text-zinc-400">{dateLabel}</p>}
          <div className="mt-1 flex flex-wrap justify-center gap-x-3 gap-y-0.5 text-xs text-zinc-500 font-mono">
            {SERVICE_TIMES.map((s, i) => (
              <span key={s.label} className="whitespace-nowrap">
                {i > 0 && <span className="mr-3 text-zinc-600">·</span>}{s.label}
              </span>
            ))}
          </div>
        </div>

        {/* Phones: sticky row of section shortcuts, so the bottom groups are
            one tap away instead of a long scroll. */}
        <nav
          aria-label="Sections"
          className="sm:hidden sticky top-0 z-20 mt-5 -mx-4 w-[calc(100%+2rem)] px-4 py-2 bg-black/60 backdrop-blur-md border-y border-white/10 flex gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {groups.map(g => (
            <a
              key={g.heading}
              href={`#${sectionId(g.heading)}`}
              className="shrink-0 whitespace-nowrap rounded-full border border-white/15 bg-white/[0.06] px-3 py-1.5 text-xs font-semibold text-zinc-200 active:bg-white/[0.15]"
            >
              {g.heading}
            </a>
          ))}
        </nav>

        {/* Navigation */}
        <div className="mt-5 sm:mt-12 w-full flex flex-col gap-6 sm:gap-7">
          {groups.map(group => (
            <section key={group.heading} id={sectionId(group.heading)} className="scroll-mt-16 sm:scroll-mt-4">
              <h2 className="text-zinc-400 text-xs font-bold uppercase tracking-[0.2em] mb-2 sm:mb-2.5 px-1 sm:px-0">{group.heading}</h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-2.5">
                {group.links.map(l => (
                  <Link
                    key={l.href}
                    href={l.href}
                    className="group flex items-center gap-3 sm:block min-h-14 sm:min-h-0 rounded-xl border border-white/10 bg-white/[0.04] backdrop-blur-sm px-4 py-3 hover:border-cyan-500/50 hover:bg-white/[0.08] active:bg-white/[0.12] transition-colors"
                  >
                    <span className="flex-1 min-w-0">
                      <span className="block text-white text-[15px] sm:text-sm font-semibold group-hover:text-cyan-300 transition-colors">{l.label}</span>
                      <span className="block text-zinc-400 text-xs leading-snug mt-0.5">{l.desc}</span>
                    </span>
                    <span aria-hidden className="sm:hidden shrink-0 text-zinc-500 text-lg leading-none">›</span>
                  </Link>
                ))}
              </div>
            </section>
          ))}
        </div>
      </main>
    </div>
  );
}
