import type { MetadataRoute } from 'next';

/**
 * PWA manifest — makes the app installable so display pages (e.g. /mic-check/prod)
 * can be opened as a standalone window with no browser chrome (no address bar /
 * tabs). In Chrome: open the page → ⋮ menu → "Cast, save, and share" →
 * "Install page as app" (or "Create shortcut… → Open as window"). The installed
 * app launches chrome-free; pair with the OS for a kiosk display.
 *
 * `display: standalone` is what removes the browser UI. The badge is white-on-
 * transparent, so the splash/background is black to match.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'FBC Production Hub',
    short_name: 'FBC Prod',
    description: 'Church production displays & live service control',
    start_url: '/',
    display: 'standalone',
    background_color: '#000000',
    theme_color: '#000000',
    icons: [
      { src: '/FBC_BADGE_WHITE.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/FBC_BADGE_WHITE.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/FBC_BADGE_WHITE.png', sizes: '2022x2022', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
