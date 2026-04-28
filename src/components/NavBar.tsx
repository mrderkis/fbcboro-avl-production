'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const NAV_LINKS = [
  { href: '/micboard',   label: 'MICBOARD'   },
  { href: '/stage-plot', label: 'STAGE PLOT' },
  { href: '/mic-check',  label: 'MIC CHECK'  },
  { href: '/admin',      label: 'ADMIN'      },
];

const STORAGE_KEY = 'production-mode';

export function NavBar() {
  const pathname = usePathname();
  const [productionMode, setProductionMode] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    setProductionMode(localStorage.getItem(STORAGE_KEY) === 'true');
  }, []);

  const toggle = () => {
    setProductionMode(prev => {
      const next = !prev;
      localStorage.setItem(STORAGE_KEY, String(next));
      return next;
    });
  };

  // Avoid flash of wrong state before localStorage is read
  if (!mounted) return null;
  // Monitor TV routes and mic-check overlay are chrome-free
  if (pathname.startsWith('/monitor') || pathname.startsWith('/mic-check')) return null;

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
