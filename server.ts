/**
 * Custom Next.js server — attaches Socket.io for real-time SSC updates.
 *
 * Run via:  npm run dev   (uses `tsx server.ts`)
 *           npm start     (uses `node --import tsx/esm server.ts` after build)
 *
 * Socket.io cannot be initialised inside a Route Handler because the App
 * Router uses the Web Request/Response API and never exposes the underlying
 * Node.js http.IncomingMessage needed for the WebSocket upgrade handshake.
 * A custom server is the correct solution.
 */

import { createServer } from 'http';
import next from 'next';
import { Server as SocketServer } from 'socket.io';
import { receiverManager } from './src/lib/ssc';
import { syncPCOToDataPool } from './src/lib/pco';

const PCO_SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

function runPcoSync(label: string): void {
  syncPCOToDataPool()
    .then(() => console.log(`[PCO] ${label} sync complete`))
    .catch((err: unknown) => console.error(`[PCO] ${label} sync failed:`, err instanceof Error ? err.message : err));
}

const dev  = process.env.NODE_ENV !== 'production';
const port = parseInt(process.env.PORT ?? '3000', 10);

const app     = next({ dev, turbopack: dev });
const handler = app.getRequestHandler();

app.prepare().then(() => {
  const httpServer = createServer((req, res) => {
    handler(req, res);
  });

  const io = new SocketServer(httpServer, {
    path: '/api/socket',
    // Allow same-origin connections (localhost dev + deployed domain)
    cors: { origin: '*', methods: ['GET', 'POST'] },
  });

  // Send current hardware snapshot to a client the moment it connects
  // so they see real state immediately instead of waiting for the next UDP tick.
  io.on('connection', (socket) => {
    const snapshot = receiverManager.getState();
    for (const recv of snapshot) {
      for (const chStr of ['1', '2'] as const) {
        const ch = Number(chStr) as 1 | 2;
        const cs = recv.channels[ch];
        socket.emit('ssc:update', {
          receiverIp:    recv.ip,
          channel:       ch,
          battery:       cs.battery,
          mute:          cs.mute,
          signal:        cs.signal,
          txConnected:   cs.txConnected,
          txName:        cs.txName,
          activeAntenna: cs.activeAntenna,
        });
      }
    }
  });

  // ── Initialise Sennheiser receiver monitoring ──
  const RECEIVER_IPS = (process.env.RECEIVER_IPS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  if (RECEIVER_IPS.length > 0) {
    receiverManager.init(io, RECEIVER_IPS);
    console.log(`[SSC] Monitoring ${RECEIVER_IPS.length} receiver(s): ${RECEIVER_IPS.join(', ')}`);
  } else {
    console.warn('[SSC] RECEIVER_IPS not set — hardware monitoring disabled.');
  }

  // ── PCO auto-sync: immediate on startup, then every 5 minutes ──
  runPcoSync('startup');
  setInterval(() => runPcoSync('scheduled'), PCO_SYNC_INTERVAL_MS);

  // ── Graceful shutdown ──
  const shutdown = () => {
    receiverManager.destroy();
    httpServer.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT',  shutdown);

  httpServer.listen(port, () => {
    console.log(`> Ready on http://localhost:${port}`);
  });
});
