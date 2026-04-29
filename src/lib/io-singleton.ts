/**
 * Thin singleton that lets server actions reach the Socket.io instance
 * created in server.ts. Call setIo(io) once at startup.
 */
import type { Server as IOServer } from 'socket.io';

let _io: IOServer | null = null;

export function setIo(io: IOServer): void {
  _io = io;
}

export function getIo(): IOServer | null {
  return _io;
}
