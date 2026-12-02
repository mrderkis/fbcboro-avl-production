'use client';

import { useSyncExternalStore } from 'react';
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

  return (
    <nav className="flex items-center justify-between px-4 h-9 bg-zinc-950 border-b border-zinc-800 shrink-0">
      <div className="flex items-center gap-1">
        <span className="text-zinc-600 text-[10px] font-bold tracking-widest uppercase mr-3 select-none">
          PRODUCTION HUB
        </span>
        {NAV_LINKS.map(({ href, label }) => {
          const active = pathname === href || pathname.startsWith(href + '/');
          return (
            <Link
              key={href}
              href={href}
              className={`px-3 py-0.5 rounded text-[11px] font-bold tracking-widest uppercase transition-colors ${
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
        className="text-[10px] font-bold tracking-widest uppercase text-zinc-600 hover:text-zinc-400 transition-colors px-2 py-0.5 rounded hover:bg-zinc-900"
      >
        PRODUCTION MODE
      </button>
    </nav>
  );
}
