'use client';

import { useEffect, useRef, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const NAV_LINKS = [
  { href: '/live',               label: 'LIVE'       },
  { href: '/live/show',          label: 'SHOW'       },
  { href: '/live/plans',         label: 'PLANS'      },
  { href: '/micboard',           label: 'MICBOARD'   },
  { href: '/monitor1',           label: 'MON 1'      },
  { href: '/monitor2',           label: 'MON 2'      },
  { href: '/stage-plot',         label: 'STAGE PLOT' },
  { href: '/mic-check',          label: 'MIC CHECK'  },
  { href: '/mic-check/prod',     label: 'MIC BOARD'  },
  { href: '/matrix',             label: 'MATRIX'     },
  { href: '/matrix/worship',     label: 'WORSHIP'    },
  { href: '/matrix/production',  label: 'PRODUCTION' },
  { href: '/matrix/broadcast',   label: 'BROADCAST'  },
  { href: '/matrix/admin',       label: 'DISPLAYS'   },
  { href: '/production-meeting', label: 'PROD MTG'   },
  { href: '/console-names',      label: 'CONSOLE'    },
  { href: '/config',             label: 'CONFIG'     },
  { href: '/admin',              label: 'ADMIN'      },
];

const STORAGE_KEY = 'production-mode';

// Module-level listener set so toggle() can notify the same tab immediately
const listeners = new Set<() => void>();

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function getSnapshot() {
  return localStorage.getItem(STORAGE_KEY) === 'true';
}

export function NavBar() {
  const pathname = usePathname();
  // null server snapshot = suppress render until client hydrates (no SSR mismatch)
  const productionMode = useSyncExternalStore(subscribe, getSnapshot, () => null);
  const stripRef = useRef<HTMLDivElement>(null);

  // On a phone the links row scrolls sideways — bring the current page's link
  // into view. Scrolls only the strip, never the page.
  useEffect(() => {
    const strip = stripRef.current;
    const el = strip?.querySelector<HTMLElement>('[data-active]');
    if (!strip || !el) return;
    strip.scrollLeft = el.offsetLeft - strip.offsetLeft - (strip.clientWidth - el.offsetWidth) / 2;
  }, [pathname, productionMode]);

  const toggle = () => {
    localStorage.setItem(STORAGE_KEY, String(!productionMode));
    listeners.forEach(cb => cb());
  };

  if (productionMode === null) return null;
  // Kiosk routes are chrome-free: monitor TVs, mic-check overlay,
  // stage-plot front/back projection views, and matrix display kiosks
  // (everything under /matrix except the admin configurator).
  if (pathname.startsWith('/monitor') || pathname.startsWith('/mic-check')) return null;
  if (pathname === '/stage-plot-front' || pathname === '/stage-plot-back') return null;
  if (pathname === '/matrix' || (pathname.startsWith('/matrix/') && !pathname.startsWith('/matrix/admin'))) return null;
  // The live SHOW screen is a clean projected output — no chrome. (The operator
  // view at /live keeps the nav.)
  if (pathname.startsWith('/live/show')) return null;

  if (productionMode) {
    return (
      <button
        onClick={toggle}
        title="Exit Production Mode"
        className="fixed top-2 right-2 z-50 w-5 h-5 rounded-full bg-zinc-800 border border-zinc-700 opacity-30 hover:opacity-100 transition-opacity"
      />
    );
  }

  // The links row scrolls sideways on its own (scrollbar hidden) instead of
  // widening the page — 18 links don't fit a phone, and an over-wide nav made
  // mobile browsers zoom every page out to fit it.
  return (
    <nav className="flex items-center gap-2 px-2 sm:px-4 h-10 sm:h-9 bg-zinc-950 border-b border-zinc-800 shrink-0 min-w-0">
      <Link
        href="/"
        className="shrink-0 text-zinc-500 hover:text-zinc-300 text-[10px] font-bold tracking-widest uppercase px-2 py-1 sm:py-0.5 sm:mr-2 rounded hover:bg-zinc-900 select-none"
      >
        <span className="sm:hidden">HUB</span>
        <span className="hidden sm:inline">PRODUCTION HUB</span>
      </Link>
      <div ref={stripRef} className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {NAV_LINKS.map(({ href, label }) => {
          const active = pathname === href || pathname.startsWith(href + '/');
          return (
            <Link
              key={href}
              href={href}
              data-active={active || undefined}
              className={`shrink-0 whitespace-nowrap px-3 py-1 sm:py-0.5 rounded text-[11px] font-bold tracking-widest uppercase transition-colors ${
                active
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-500 hover:text-zinc-300 hover:bg-zinc-900'
              }`}
            >
              {label}
            </Link>
          );
        })}
      </div>

      <button
        onClick={toggle}
        title="Production Mode"
        className="shrink-0 text-[10px] font-bold tracking-widest uppercase text-zinc-600 hover:text-zinc-400 transition-colors px-2 py-1 sm:py-0.5 rounded hover:bg-zinc-900"
      >
        <span className="sm:hidden">PROD</span>
        <span className="hidden sm:inline">PRODUCTION MODE</span>
      </button>
    </nav>
  );
}
