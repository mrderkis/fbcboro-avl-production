export const dynamic = 'force-dynamic';

import Link from 'next/link';
import { readCurrentPlanMeta } from '@/lib/live/assemble';
import { SERVICE_TIMES } from '@/config/serviceTimes';

// Navigation groups — every page in the app, organized for the hub.
const NAV_GROUPS: { heading: string; links: { href: string; label: string; desc: string }[] }[] = [
  {
    heading: 'Live Service',
    links: [
      { href: '/live',       label: 'Live Operator', desc: 'Run the service — cues, drift, skip, end' },
      { href: '/live/show',  label: 'Show View',     desc: 'Presenter screen — prev / now / next' },
      { href: '/live/plans', label: 'Plans',         desc: 'Recorded services — times & history' },
    ],
  },
  {
    heading: 'Displays',
    links: [
      { href: '/monitor1',   label: 'Monitor 1',  desc: 'Left screen — receiver HUD' },
      { href: '/monitor2',   label: 'Monitor 2',  desc: 'Right screen — HUD + plan' },
      { href: '/micboard',   label: 'Micboard',   desc: 'Live mic control board' },
      { href: '/mic-check',      label: 'Mic Check (Stage)', desc: 'Transparent — pops muted mics only' },
      { href: '/mic-check/prod', label: 'Mic Board (Producer)', desc: 'All 16 mics — off / muted / live' },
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
      { href: '/matrix/worship',   label: 'Worship',    desc: 'Green room display' },
      { href: '/matrix/broadcast', label: 'Broadcast',  desc: 'Broadcast control display' },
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
      { href: '/config',      label: 'Display Config', desc: 'Card sizes, image scale, live show' },
      { href: '/matrix/admin', label: 'Matrix Admin',  desc: 'Configure matrix displays' },
      { href: '/admin',       label: 'Admin',          desc: 'PCO + receiver settings' },
    ],
  },
];

export default async function Home() {
  const meta = await readCurrentPlanMeta();
  const planDate = meta.date ? new Date(meta.date) : null;
  const dateLabel = planDate && !Number.isNaN(planDate.getTime())
    ? planDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })
    : null;

  return (
    <div className="relative flex-1 min-h-screen overflow-hidden bg-black text-white">
      {/* Blurred + darkened mosaic background (same art as the mic boards). */}
      <div
        className="absolute pointer-events-none"
        style={{
          inset: '-40px',
          backgroundImage: "url('/background/LEFT SCREEN.png')",
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          filter: 'blur(26px) brightness(0.35)',
          transform: 'scale(1.1)',
        }}
      />
      <div className="absolute inset-0 pointer-events-none bg-black/45" />

      {/* Content */}
      <main className="relative z-10 mx-auto max-w-5xl px-6 py-14 flex flex-col items-center">
        {/* Hero: badge + title + relevant data */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/FBC_BADGE_WHITE.png"
          alt="FBC badge"
          className="w-40 h-40 sm:w-52 sm:h-52 object-contain drop-shadow-[0_4px_24px_rgba(0,0,0,0.6)]"
        />
        <h1 className="mt-6 text-3xl sm:text-4xl font-bold tracking-tight text-center">Production Hub</h1>

        {/* Relevant data — current plan + service times */}
        <div className="mt-4 flex flex-col items-center gap-1 text-center">
          {meta.title && meta.title !== 'Service' && (
            <p className="text-lg sm:text-xl text-zinc-200 font-medium">{meta.title}</p>
          )}
          {dateLabel && <p className="text-sm text-zinc-400">{dateLabel}</p>}
          <p className="text-xs text-zinc-500 font-mono mt-1">
            {SERVICE_TIMES.map(s => s.label).join('  ·  ')}
          </p>
        </div>

        {/* Navigation */}
        <div className="mt-12 w-full flex flex-col gap-7">
          {NAV_GROUPS.map(group => (
            <section key={group.heading}>
              <h2 className="text-zinc-400 text-xs font-bold uppercase tracking-[0.2em] mb-2.5">{group.heading}</h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {group.links.map(l => (
                  <Link
                    key={l.href}
                    href={l.href}
                    className="group rounded-xl border border-white/10 bg-white/[0.04] backdrop-blur-sm px-4 py-3 hover:border-cyan-500/50 hover:bg-white/[0.08] transition-colors"
                  >
                    <span className="block text-white text-sm font-semibold group-hover:text-cyan-300 transition-colors">{l.label}</span>
                    <span className="block text-zinc-400 text-xs leading-snug mt-0.5">{l.desc}</span>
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
