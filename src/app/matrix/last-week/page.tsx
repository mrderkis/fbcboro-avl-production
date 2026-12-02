import { getLastWeek } from '@/app/actions/last-week';

/**
 * /matrix/last-week — what was sung last Sunday and who served, nothing else.
 *
 * Deliberately small: a single narrow column that hugs its content instead of
 * filling the screen, so it can sit on a phone or share a monitor with
 * something else. No controls, no countdown, no blockouts, no declines.
 *
 * Costs nothing to render — everything comes off disk (see actions/last-week).
 */

// The archive is rewritten at runtime by the Matrix displays, so this route has
// to read it per-request rather than baking a build-time copy in.
export const dynamic = 'force-dynamic';

export const metadata = { title: 'Last Week' };

export default async function LastWeekPage() {
  const data = await getLastWeek();

  return (
    <div className="bg-[#090C0F] text-white font-poppins p-4 flex-1 min-h-0 overflow-y-auto">
      <div className="max-w-sm">
        <h1 className="text-[11px] font-black uppercase tracking-[0.2em] text-[#35E1E5]">
          Last Week
        </h1>

        {!data ? (
          <p className="mt-2 text-[13px] text-slate-500">
            Nothing archived yet — this fills in after the next service.
          </p>
        ) : (
          <>
            <div className="mt-0.5 mb-3 leading-tight">
              <div className="text-[17px] font-black font-larken uppercase tracking-tight">
                {data.date}
              </div>
              {data.title && (
                <div className="text-[11px] text-slate-400 truncate">{data.title}</div>
              )}
              {data.series && (
                <div className="text-[10px] uppercase tracking-widest text-slate-600 truncate">
                  {data.series}
                </div>
              )}
            </div>

            {/* Songs */}
            <Section label="Songs">
              {data.songs.length ? (
                <ol className="space-y-0.5">
                  {data.songs.map((s, i) => (
                    <li key={`${s.title}-${i}`} className="flex gap-2 text-[13px] leading-snug">
                      <span className="text-slate-600 tabular-nums w-3 shrink-0">{i + 1}</span>
                      <span className="font-bold">{s.title}</span>
                      {s.leader && (
                        <span className="text-slate-500 truncate">{s.leader}</span>
                      )}
                    </li>
                  ))}
                </ol>
              ) : (
                <Empty>No songs recorded.</Empty>
              )}
            </Section>

            {/* Roster */}
            <Section label="Served">
              {data.hasRoster ? (
                <div className="space-y-2">
                  {data.teams.map((team) => (
                    <div key={team.name}>
                      <div className="text-[9px] font-black uppercase tracking-widest text-slate-500 mb-0.5">
                        {team.name}
                      </div>
                      <div className="flex flex-wrap gap-x-2 gap-y-0.5">
                        {team.people.map((p, i) => (
                          <span key={`${p.name}-${i}`} className="text-[12px] leading-snug">
                            <span className="text-slate-600 mr-1">{p.slot}</span>
                            <span className="font-bold">{p.name}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <Empty>
                  No roster archived for this date yet — it records from the next service on.
                </Empty>
              )}
            </Section>
          </>
        )}
      </div>
    </div>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="mb-3">
      <h2 className="text-[9px] font-black uppercase tracking-widest text-slate-500 border-b border-white/10 pb-0.5 mb-1">
        {label}
      </h2>
      {children}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-[11px] text-slate-600 italic leading-snug">{children}</p>;
}
