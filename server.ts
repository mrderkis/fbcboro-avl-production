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
import { syncPCOToDataPool, fetchPlanItems } from './src/lib/pco';
import type { PcoPlanItem } from './src/lib/pco';
import * as pcoSync from './src/lib/pcoSyncService';
import { describeSync, isWithinSyncWindow, runScheduledSyncIfDue } from './src/lib/googleSheetSync';
import { hourlyConsoleNames } from './src/lib/consoleNames/service';
import { pushedListPlanItems } from './src/lib/displayPlan';
import { SPECIAL_EVENTS_PATH, refreshSpecialEvents } from './src/lib/consoleNames/upcoming';
import { existsSync } from 'fs';
import { startPcoLogger }        from './src/lib/pcoApiLogger';
import { setIo } from './src/lib/io-singleton';
import { readStagePositions, writeStagePositions } from './src/lib/stage-positions';
import { readSettings, buildChannelMap } from './src/lib/settings';
import { checkAutoStart } from './src/lib/live/control';
import type { Server as IOServer } from 'socket.io';

const PCO_SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * After each PCO sync, check whether the currently-live PCO plan item
 * matches a scene in stage-positions.json and auto-advance if so.
 *
 * The live-item lookup is stubbed with a TODO comment — wire it up when
 * PCO Live API access (WebSocket or REST) is available.
 */
async function checkSceneAutoAdvance(
  io: IOServer,
  planId: string,
): Promise<void> {
  const stageData = await readStagePositions();

  // Build reverse map: pcoItemId → sceneId
  const itemToScene = new Map<string, string>();
  for (const scene of Object.values(stageData.scenes)) {
    if (scene.pcoItemId) itemToScene.set(scene.pcoItemId, scene.id);
  }
  if (itemToScene.size === 0) return; // no PCO-linked scenes yet

  // TODO: Replace the stub below with a real PCO Live API call.
  // PCO Services v2 exposes live state via their WebSocket / Live controller.
  // Example REST path (verify with PCO docs before uncommenting):
  //   GET /services/v2/plans/{planId}/live
  // Expected shape: { data: { relationships: { current_item: { data: { id } } } } }
  //
  // Once you have currentItemId, the remainder of this function handles
  // writing the new activeSceneId and emitting to browsers automatically.
  let currentItemId: string | null = null;
  try {
    // Fetch plan items so they appear in logs — useful for creating scenes
    // via upsertScene in the future UI.
    const items = await fetchPlanItems(planId);
    if (items.length > 0) {
      console.log(
        `[PCO] Plan ${planId} has ${items.length} item(s). ` +
        `Linked scenes: ${itemToScene.size}`,
      );
    }

    // Plug in live item detection here:
    // const liveResp = await pcoFetch<...>(`/plans/${planId}/live`);
    // currentItemId = liveResp.data?.relationships?.current_item?.data?.id ?? null;
  } catch (err) {
    console.warn('[Stage] Scene auto-advance check failed (non-critical):', err instanceof Error ? err.message : err);
  }

  if (!currentItemId) return;

  const targetSceneId = itemToScene.get(currentItemId);
  if (!targetSceneId || targetSceneId === stageData.activeSceneId) return;

  stageData.activeSceneId = targetSceneId;
  await writeStagePositions(stageData);

  io.emit('stage:scene-change', {
    sceneId:          targetSceneId,
    defaultPositions: stageData.scenes['default']?.puckPositions ?? {},
    scenePositions:   stageData.scenes[targetSceneId]?.puckPositions ?? {},
  });

  console.log(`[Stage] Auto-advanced to scene '${targetSceneId}' (PCO item: ${currentItemId})`);
}

function runPcoSync(io: IOServer, label: string): void {
  syncPCOToDataPool()
    .then(async data => {
      console.log(`[PCO] ${label} sync complete`);

      // Plan order for /monitor2's right-hand panel. syncPCOToDataPool just
      // dropped the items cache, so this is a fresh read of the live plan.
      // checkSceneAutoAdvance's own fetchPlanItems call below then hits cache,
      // so this costs at most one extra PCO request per sync interval.
      let planItems: PcoPlanItem[] = [];
      if (data.planId) {
        try {
          planItems = await fetchPlanItems(data.planId);
        } catch (err) {
          console.warn(`[PCO] ${label} plan-items fetch failed:`, err instanceof Error ? err.message : err);
        }
      }

      // Push fresh song-leader assignments and plan order to all connected
      // clients so they update without needing a browser refresh.
      // While a saved console-names list is on the consoles (e.g. the
      // Christmas program), /monitor2 shows that list's plan order instead.
      const shownItems = (await pushedListPlanItems()) ?? planItems;
      io.emit('pco:sync', { songAssignments: data.songAssignments ?? [], planItems: shownItems });

      checkSceneAutoAdvance(io, data.planId).catch((err: unknown) => {
        console.warn('[Stage] Scene auto-advance error:', err instanceof Error ? err.message : err);
      });
    })
    .catch((err: unknown) => console.error(`[PCO] ${label} sync failed:`, err instanceof Error ? err.message : err));
}

const dev  = process.env.NODE_ENV !== 'production';
const port = parseInt(process.env.PORT || '5050', 10);

const app     = next({ dev });
const handler = app.getRequestHandler();

app.prepare().then(async () => {
  const settings   = await readSettings();
  const channelMap = buildChannelMap(settings, process.env.RECEIVER_IPS);
  const httpServer = createServer((req, res) => {
    handler(req, res);
  });

  const io = new SocketServer(httpServer, {
    path: '/api/socket',
    // Allow same-origin connections (localhost dev + deployed domain)
    cors: { origin: '*', methods: ['GET', 'POST'] },
  });

  // Expose io to server actions (setActiveScene, etc.)
  setIo(io);

  // Kick off the PCO People cache load/seed. Fire-and-forget so we don't
  // block the HTTP server boot — lookups fall back to undefined until ready.
  pcoSync.initialize().catch((err: unknown) => {
    console.error('[pcoSync] init failed:', err instanceof Error ? err.message : err);
  });

  // Console names lists upcoming Special Events from special-events.json, which
  // the hourly console-names job refreshes. Fetch it once at boot only if it
  // has never been written, so the page isn't empty until the first hour.
  if (!existsSync(SPECIAL_EVENTS_PATH)) {
    setTimeout(() => {
      refreshSpecialEvents().then((n) => console.log(`[console-names] ${n} special events`))
        .catch((err: unknown) => console.error('[console-names] special events:', err instanceof Error ? err.message : err));
    }, 30_000);
  }

  // Send current hardware snapshot to a client the moment it connects
  // so they see real state immediately instead of waiting for the next UDP tick.
  io.on('connection', (socket) => {
    const snapshot = receiverManager.getState();
    for (const recv of snapshot) {
      for (const chStr of ['1', '2'] as const) {
        const ch = Number(chStr) as 1 | 2;
        const cs = recv.channels[ch];
        socket.emit('ssc:update', {
          receiverIp:      recv.ip,
          channel:         ch,
          battery:         cs.battery,
          mute:            cs.mute,
          rxMute:          cs.rxMute,
          txMute:          cs.txMute,
          muteConfig:      cs.muteConfig,
          signal:          cs.signal,
          af:              cs.af,
          txConnected:     cs.txConnected,
          txName:          cs.txName,
          activeAntenna:   cs.activeAntenna,
          batteryLifetime: cs.batteryLifetime,
          frequency:       cs.frequency,
        });
      }
    }

    // Relay live puck drag positions to all other connected clients
    socket.on('stage:puck-move', (data: { posKey: string; x: number; y: number }) => {
      socket.broadcast.emit('stage:puck-move', data);
    });

    // Relay bulk position updates (e.g. template apply) so other clients animate
    socket.on('stage:bulk-move', (data: { positions: Record<string, { x: number; y: number }> }) => {
      socket.broadcast.emit('stage:bulk-move', data);
    });

    // Relay live stage-asset edits (move/resize) for snappy multi-client sync.
    // Server-side updateAssets() action emits the authoritative snapshot via io.
    socket.on('stage:asset-move', (data: { id: string; x: number; y: number; width: number; height: number }) => {
      socket.broadcast.emit('stage:asset-move', data);
    });

    // Same idea for text-label drag/resize.
    socket.on('stage:text-move', (data: { id: string; x: number; y: number; width: number; height: number }) => {
      socket.broadcast.emit('stage:text-move', data);
    });
  });

  // ── Initialise Sennheiser receiver monitoring ──
  const RECEIVER_IPS = (process.env.RECEIVER_IPS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  if (RECEIVER_IPS.length > 0) {
    receiverManager.init(io, RECEIVER_IPS, channelMap);
    console.log(`[SSC] Monitoring ${RECEIVER_IPS.length} receiver(s): ${RECEIVER_IPS.join(', ')}`);
  } else {
    console.warn('[SSC] RECEIVER_IPS not set — hardware monitoring disabled.');
  }

  // ── PCO API telemetry → "PCO" tab of the shared Google Sheet ──
  startPcoLogger();

  // ── PCO auto-sync: immediate on startup, then every 5 minutes ──
  runPcoSync(io, 'startup');
  setInterval(() => runPcoSync(io, 'scheduled'), PCO_SYNC_INTERVAL_MS);

  // ── Live auto-start: check every 20s; cue the first item of a service the
  //    moment its scheduled time arrives (uses cached plan data — no extra PCO).
  setInterval(() => {
    checkAutoStart().then((ids) => {
      if (ids.length) console.log(`[live] auto-started service(s): ${ids.join(', ')}`);
    }).catch((err: unknown) => {
      console.error('[live] auto-start check failed:', err instanceof Error ? err.message : err);
    });
  }, 20_000);

  // ── Google Sheet sync: check every minute, fire on the hour if in window.
  //    Window: Mon–Sat 05:00–22:00; Sun 04:00–14:00 (handled in googleSheetSync).
  //    Console names (the /console-names page) run right after, so in "sheet"
  //    mode they pick up the names the sheet sync just wrote — even if that
  //    sync failed.
  setInterval(() => {
    const now = new Date();
    runScheduledSyncIfDue(now).then((r) => {
      if (r) console.log(`[gsheet] hourly sync: ${describeSync(r)}`);
    }).catch((err: unknown) => {
      console.error('[gsheet] hourly sync failed:', err instanceof Error ? err.message : err);
    }).finally(() => {
      if (now.getMinutes() !== 0 || !isWithinSyncWindow(now)) return;
      hourlyConsoleNames().then((msg) => {
        if (msg) console.log(`[console-names] hourly: ${msg}`);
      }).catch((err: unknown) => {
        console.error('[console-names] hourly failed:', err instanceof Error ? err.message : err);
      });
    });
  }, 60_000);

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
