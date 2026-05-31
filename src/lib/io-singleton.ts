/**
 * Process-wide handle to the Socket.io instance created in server.ts, so server
 * actions can broadcast to clients.
 *
 * WHY globalThis (not a module-level `let`): the custom server (server.ts, loaded
 * by tsx) and the Next.js App-Router server-action bundle do NOT share a module
 * registry — each gets its own instance of this module. A module-level `let _io`
 * set by server.ts would therefore read back as `null` inside a server action,
 * so every action-side `getIo()?.emit(...)` silently no-ops (symptom: saves
 * persist + a refresh shows them, but no real-time push reaches other windows).
 * Stashing the instance on globalThis makes it truly process-wide, shared across
 * every module instance. Mirrors the __PCO_CACHE__ pattern in pco.ts.
 */
import type { Server as IOServer } from 'socket.io';

declare global {
  // eslint-disable-next-line no-var
  var __SOCKET_IO__: IOServer | null | undefined;
}

export function setIo(io: IOServer): void {
  globalThis.__SOCKET_IO__ = io;
}

export function getIo(): IOServer | null {
  return globalThis.__SOCKET_IO__ ?? null;
}
