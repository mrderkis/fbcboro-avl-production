# FBC Boro AVL — Production Hub · Project Log

Last updated: 2026-04-28

---

## 1. What This App Is

A real-time church production dashboard that combines Planning Center Online (PCO) service plan data with live Sennheiser EW-DX receiver telemetry. It gives the A1 and production team two tools:

- **Micboard** — a 1920×1080 display per monitor showing every wireless mic channel's battery, signal, mute state, and name-integrity check in real time.
- **Stage Plot** — an interactive stage map showing who is standing where, their puck updating live as mics go hot/muted.

---

## 2. Current Architecture

### Runtime

| Layer | Technology |
|---|---|
| Framework | Next.js 16.x — App Router |
| Server | Custom `server.ts` (Node.js `http` + `next()`) |
| Real-time | Socket.io attached at `/api/socket` |
| Hardware bridge | UDP (port 45) via Sennheiser SSC protocol |
| Persistence | Flat JSON files (`data-pool.json`, `settings.json`) |

### Why a custom server?

Next.js App Router uses the Web Request/Response API. There is no access to the underlying Node.js `http.IncomingMessage`, which is required for the WebSocket upgrade handshake Socket.io needs. A custom server is the only correct solution — not a Route Handler.

```
server.ts
  └─ creates Node http.Server
  └─ attaches Socket.io (path: /api/socket)
  └─ calls receiverManager.init(io, receiverIPs)   ← starts UDP listeners
  └─ passes all other requests to Next.js handler
```

### Startup scripts (package.json)

```json
"dev":   "npx tsx server.ts",
"build": "next build",
"start": "NODE_ENV=production npx tsx server.ts"
```

### Key source files

```
src/
  app/
    layout.tsx              ← Root layout with persistent <NavBar />
    micboard/
      page.tsx              ← Server Component: loads pool + settings, builds initialCards
      MicboardClient.tsx    ← Client Component: Socket.io, two MonitorCanvas instances
    stage-plot/
      page.tsx              ← Renders <StagePlot stageImage="/stage-bg.jpg" />
    admin/
      page.tsx              ← Loads settings + lastSynced
      AdminClient.tsx       ← PCO config, receiver management, monitor assignment
    actions/
      pco.ts                ← syncAction() server action → revalidatePath('/micboard')
      settings.ts           ← load/save/test-connection server actions
  components/
    NavBar.tsx              ← Client Component: links + Production Mode toggle
    stage-plot/
      StagePlot.tsx         ← Server Component: reads data-pool.json + settings
      StagePlotCanvas.tsx   ← Client Component: drag, Socket.io mute/battery/glow
  lib/
    pco.ts                  ← PCO API sync engine (rate-limit, cache, RF assignment)
    ssc.ts                  ← Sennheiser SSC bridge (UDP, subscriptions, persistence)
    settings.ts             ← Read/write src/data/settings.json
  data/
    settings.json           ← App config (credentials, receiver IPs, monitor layout)
    data-pool.json          ← Written by PCO sync; extended by SSC bridge
```

---

## 3. Environment Variables (.env.local)

Create `.env.local` in the project root. All of these can alternatively be configured through the Admin dashboard (which writes to `src/data/settings.json`), but environment variables take precedence and are the right choice for production deployment.

```env
# ── Planning Center Online ───────────────────────────────────────────────────
PCO_APP_ID=your_pco_oauth_app_id
PCO_SECRET=your_pco_oauth_secret

# ── Sennheiser Receiver IPs ──────────────────────────────────────────────────
# Comma-separated, in order. First IP = RF1/RF2, second = RF3/RF4, etc.
RECEIVER_IPS=192.168.121.11,192.168.121.12,192.168.121.13,192.168.121.14,192.168.121.15,192.168.121.16,192.168.121.17,192.168.121.18,192.168.121.19,192.168.121.20

# ── Optional ─────────────────────────────────────────────────────────────────
PORT=3000                  # default 3000
```

> If `RECEIVER_IPS` is not set, the server logs a warning and hardware monitoring is disabled. The Micboard and Stage Plot will still display PCO data but all SSC fields (battery, mute, signal) will remain null.

> If `PCO_APP_ID` / `PCO_SECRET` are not set, the sync engine falls back to the values stored in `settings.json`. Both paths work; env vars are preferred for security.

---

## 4. Data Flow

```
PCO API
  └─ pco.ts: syncPCOToDataPool()
       ├─ fetches plan, team members, RF assignments from notes
       └─ writes → src/data/data-pool.json
            └─ { planId, planTitle, planDate, lastSynced, vocalists[], band[] }

Sennheiser EW-DX receivers (UDP port 45)
  └─ ssc.ts: ReceiverManager
       ├─ subscribes to each IP, renews every 25s (lifetime = 30s)
       ├─ reads: battery, mute, signal, txName, activeAntenna per channel
       ├─ on txName received: persistHardwareName(rfKey, name)
       │    └─ writes → data-pool.json under hardwareNames[rfKey]
       └─ emits 'ssc:update' via Socket.io to all connected browsers

Browser (client components)
  └─ listens on socket 'ssc:update' → updates React state in real time
```

### data-pool.json shape

```jsonc
{
  "planId":     "12345",
  "planTitle":  "Sunday Morning",
  "planDate":   "2026-04-26T...",
  "lastSynced": "2026-04-26T10:00:00Z",
  "vocalists":  [{ "id", "name", "team", "position", "micAssignment", "status" }],
  "band":       [{ "id", "name", "team", "position", "micAssignment", "status" }],
  // Written by SSC bridge:
  "hardwareNames": { "RF1": "John Smith", "RF2": "Sarah Jones", ... },
  "warnings":      [{ "receiverIp", "channel", "level", "timestamp" }]
}
```

---

## 5. Hardware Name Mismatch Logic

Every Sennheiser transmitter has a name label programmed into it (set via Wireless Systems Manager). When the SSC bridge reads `txName` from a receiver, it:

1. Persists the name to `data-pool.json` → `hardwareNames[rfKey]` (so it survives a page reload before the next UDP tick).
2. Emits it in every `ssc:update` socket event as `txName`.

The Micboard compares `card.name` (PCO-assigned person this week) against `card.hardwareName` (what the physical transmitter says). A mismatch means the wrong mic pack was given to a person — common when mics are rotated.

**Visual indicators:**
- Micboard: amber pulsing border (`@keyframes amberPulse`, 2.5s) + "MISMATCH" text badge
- Stage Plot: tooltip highlights the hardware name in amber and shows the PCO name below it

---

## 6. Micboard Specs

### Layout

Two independent 1920×1080 monitor canvases, each showing up to 8 channels. The canvas is rendered at full resolution and CSS-scaled to fit the viewport. The left/right assignment of RF channels is configured per installation via the Admin dashboard.

| Constant | Value |
|---|---|
| `CANVAS_W` | 1920 |
| `CANVAS_H` | 1080 |
| `CARD_W` | 235 |
| `CARD_H` | 1075 |
| `HEADER_H` | 57 |
| Cards per monitor | 8 |
| X offsets | 0, 240, 480, 720, 960, 1200, 1440, 1680 |

The number of RF channels is dynamic: `receivers.length × 2`. With 10 receivers = RF1–RF20.

### Card anatomy (top to bottom)

1. **Header** — RF key (cyan), person name (PCO), MISMATCH badge if applicable
2. **Body** — A/B antenna status, RSQI signal bars (5-segment, bottom-to-top fill), LIVE/MUTED status, NO LINK icon when `txConnected = false`
3. **Footer** — battery percentage, hardware name, PCO role

### Recent UI optimizations

- `MonitorCard` wrapped with `React.memo` — a battery update on RF5 only re-renders that one card
- Battery percentage color uses `transition-colors duration-700` for smooth threshold crossings
- RSQI bars use `transition-colors duration-300`
- Mismatch: static amber border replaced with `@keyframes amberPulse` (slow 2.5s glow, 8px→32px box-shadow)

---

## 7. Stage Plot Specs

### Color logic — team-aware

Colors only apply to Band members. All Vocalists render gold regardless of their vocal range label (preventing a "Bass Vocalist" from turning purple).

| Condition | Color | Applies to |
|---|---|---|
| position includes `eg`, `electric`, `acoustic` | Pink | Band only |
| position includes `bass`, `drum` | Purple | Band only |
| position includes `piano`, `keys` | Green | Band only |
| Default | Gold | All Vocalists + Band fallback |

### Coordinate persistence

Key: `stage-plot-positions-v2` (localStorage)

The key for each puck is the **PCO position name** (e.g., `"Lead Vocal"`, `"Drums"`), not the RF number. This means the drummer's puck stays in the same spot every Sunday even if the RF channel assignment changes week to week.

**Staging area:** Members with no saved position are placed in a row at the top of the canvas (`y = 24`, spaced `BOX + 20 = 100px` apart). Dragging a puck off the staging area and releasing saves its new location. A `useEffect([members])` watches for new members added mid-week and places only the new ones into staging — existing saved positions are never disturbed.

**Snap-to-grid:** All drag moves snap to a 20px grid for clean, aligned layouts.

### Live SSC overlays on pucks

All overlays are keyed by `member.micAssignment` (the RF key). Non-mic band members show no live data.

| State | Visual |
|---|---|
| Muted (`mute === true`) | Red overlay with white ×, covers the full puck |
| Battery < 15% | Red pulsing border (`@keyframes redPulse`, 1.2s) |
| Unmuted + signal > 10% | White glow ring + halo (active speaker aura) |
| Hover (any puck with a receiver) | Tooltip below puck: hardware name, amber if mismatch |

Priority order: Selected > Low Battery > Active > Normal.

---

## 8. Admin Dashboard

Route: `/admin`

Sections:
- **System Status** — Socket.io connection indicator, last PCO sync timestamp, per-receiver heartbeat (green/red dot, polled every 8s via `getHeartbeatAction()`)
- **PCO Configuration** — App ID, Secret (saved to `settings.json`, clears in-memory cache via `clearPcoCache()`)
- **Receiver Configuration** — Add/remove receiver IPs with labels, test-connection UDP ping (2s timeout), triggers `receiverManager.reinitialize()` on save
- **Monitor Assignment** — Click RF badges to toggle between Left Screen / Right Screen. Saved to `settings.json` → `monitor1RfKeys` / `monitor2RfKeys`

---

## 9. Navigation

A persistent `<NavBar />` (client component, rendered in `layout.tsx`) links between:
- `/micboard` — Micboard Pro
- `/stage-plot` — Stage Plot
- `/admin` — Admin

**Production Mode toggle** (top-right button): collapses the nav to a nearly-invisible 20px dot fixed in the corner. State persists in `localStorage` under key `production-mode`. Click the dot to restore the nav. Keeps the screen clean during a live service.

---

## 10. Pending Tasks

### Remote Hardware Control
Push configuration changes back to the Sennheiser receivers via SSC (e.g., rename a transmitter, change RF frequency, lock controls). Requires extending `ssc.ts` to send SET commands over UDP in addition to the current subscribe/GET flow. UI would live in the Admin dashboard or on the Micboard card context menu.

### PCO Plan Ticker
A scrolling or paginated display of the full service order (items, songs, times) synced from PCO's plan items endpoint. Would replace the static `planTitle` / `planDate` header with a live rundown so the A1 can see what's coming up next without switching screens.

### Active Speaker Glow — Refinement
The initial implementation (white box-shadow ring when unmuted + signal > 10%) was shipped in the last session. Potential enhancements:
- Configurable signal threshold via Admin
- Option to show a live RSQI "breath" animation tied to the actual signal value rather than a binary threshold
- Color tinting (e.g., slight cyan tint on active puck to distinguish from selected state)

---

## 11. Known Constraints & Notes

- **`data-pool.json` is not atomic.** Concurrent writes (PCO sync + SSC bridge both write to the file) could theoretically corrupt it on very slow machines. A SQLite or append-only log would be safer if the app scales.
- **SSC subscriptions are per-process.** If the Node process restarts, receivers need ~30s to re-establish subscriptions. During that window, battery/mute data is stale. The heartbeat system in Admin shows a red dot for receivers not seen within 60s.
- **The app is designed for a single production machine** on the same LAN as the Sennheiser receivers. Remote deployment (cloud) would require a VPN or UDP tunnel since SSC uses port 45 on the local network.
- **PCO credentials are stored in plaintext** in `settings.json`. For a multi-user deployment, move them exclusively to `.env.local` and remove the admin UI fields for credentials.
