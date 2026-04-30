'use strict';

/**
 * RTSP → WebSocket relay for the stage plot live video background.
 *
 * Uses node-rtsp-stream to pull the RTSP feed through FFmpeg and broadcast
 * MPEG1 video over a plain WebSocket server (port 9999).  JSMpeg on the
 * frontend decodes and renders it to a <canvas>.
 *
 * FFmpeg must be installed and available on PATH.
 */

const Stream = require('node-rtsp-stream');

/** @type {{ stop: () => void } | null} */
let activeStream = null;

const RTSP_URL = 'rtsp://192.168.45.216:8554/main/av';
const WS_PORT  = 9999;

function startRelay() {
  if (activeStream) return; // already running

  activeStream = new Stream({
    name:      'stage-camera',
    streamUrl:  RTSP_URL,
    wsPort:     WS_PORT,
    ffmpegOptions: {
      // Downscale to 720p, cap at 20 fps, use ultrafast preset so the
      // Windows production machine isn't CPU-throttled by the encode.
      '-vf':     'scale=1280:720',
      '-r':      '20',
      '-b:v':    '600k',
      '-preset': 'ultrafast',
      '-tune':   'zerolatency',
    },
  });

  console.log(`[Video] RTSP relay started  ${RTSP_URL}  →  ws://*:${WS_PORT}`);
}

function stopRelay() {
  if (!activeStream) return;
  try { activeStream.stop(); } catch { /* already stopped */ }
  activeStream = null;
  console.log('[Video] RTSP relay stopped');
}

/** @returns {boolean} */
function isRunning() {
  return activeStream !== null;
}

module.exports = { startRelay, stopRelay, isRunning };
