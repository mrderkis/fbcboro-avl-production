'use strict';

/**
 * Grabs a single JPEG frame from the RTSP camera every 20 seconds and
 * overwrites public/stage-bg.jpg so the stage-plot pages can show a
 * low-overhead live-ish background without a streaming stack.
 *
 * Requires FFmpeg on PATH.  Silently retries on the next interval if the
 * camera is unreachable — never crashes the server.
 */

const { execFile } = require('child_process');
const path = require('path');

const RTSP_URL    = 'rtsp://192.168.45.216:8554/main/av';
const OUTPUT_PATH = path.join(process.cwd(), 'public', 'stage-bg.jpg');
const INTERVAL_MS = 20_000;
const TIMEOUT_MS  = 10_000;

let running = false;

function captureFrame() {
  if (running) return; // don't stack calls
  running = true;

  execFile(
    'ffmpeg',
    [
      '-rtsp_transport', 'tcp',
      '-i',              RTSP_URL,
      '-frames:v',       '1',
      '-q:v',            '3',
      '-y',              OUTPUT_PATH,
    ],
    { timeout: TIMEOUT_MS },
    (err) => {
      running = false;
      if (!err) return;
      if (err.code === 'ENOENT') {
        console.warn('[Snapshot] FFmpeg not found — install ffmpeg and add it to PATH');
      } else if (err.killed) {
        console.warn('[Snapshot] FFmpeg timed out grabbing frame (camera unreachable?)');
      } else {
        console.warn('[Snapshot] FFmpeg error:', err.message.split('\n')[0]);
      }
    },
  );
}

function startSnapshotService() {
  captureFrame(); // immediate first capture
  setInterval(captureFrame, INTERVAL_MS);
  console.log(`[Snapshot] Started — refreshing stage-bg.jpg every ${INTERVAL_MS / 1000}s from ${RTSP_URL}`);
}

module.exports = { startSnapshotService };
