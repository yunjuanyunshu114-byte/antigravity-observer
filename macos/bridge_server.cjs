#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const MACOS_DIR = __dirname;
const REPO_ROOT = process.env.NEKO_REPO_ROOT
  ? path.resolve(process.env.NEKO_REPO_ROOT)
  : path.resolve(MACOS_DIR, '..');

const PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'gemini-neko-cockpit');
const DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENDER_UUID_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![/a-z0-9_-])/i;

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return '';
}

const MAIN_BRIDGE_PATH = firstExisting([
  path.join(MACOS_DIR, 'hud', 'main_bridge.js'),
  path.join(REPO_ROOT, 'hud', 'main_bridge.js')
]);

const PRELOAD_HUD_PATH = firstExisting([
  path.join(MACOS_DIR, 'hud', 'preload_hud.js'),
  path.join(REPO_ROOT, 'hud', 'preload_hud.js')
]);

const SIDECAR_SERVER_PATH = firstExisting([
  path.join(PLUGIN_DIR, 'sidecars', 'neko-cockpit', 'server.cjs'),
  path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'server.cjs')
]);

const HUD_HTML_PATH = path.join(MACOS_DIR, 'hud.html');

if (!MAIN_BRIDGE_PATH || !PRELOAD_HUD_PATH) {
  console.error('[neko-mac-bridge] Missing hud/main_bridge.js or hud/preload_hud.js');
  process.exit(1);
}

// ---- 1. Load unmodified hud/main_bridge.js with a minimal Electron IPC shim ----
const ipcHandlers = new Map();
let pendingPickedFilePath = null;

const mockElectron = {
  ipcMain: {
    handle(channel, fn) {
      ipcHandlers.set(channel, fn);
    }
  },
  BrowserWindow: {
    fromWebContents() {
      return null;
    }
  },
  dialog: {
    async showOpenDialog() {
      const fp = pendingPickedFilePath;
      pendingPickedFilePath = null;
      if (!fp) return { canceled: true, filePaths: [] };
      return { canceled: false, filePaths: [fp] };
    }
  }
};

const origModuleLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') return mockElectron;
  return origModuleLoad.apply(this, arguments);
};
try {
  require(MAIN_BRIDGE_PATH);
} finally {
  Module._load = origModuleLoad;
}

// ---- 2. Optionally run embedded AgyCockpitServer if Antigravity Sidecar is not already alive ----
let embeddedSidecar = null;

function readJsonSafe(fp) {
  try {
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function findRunningSidecar() {
  const candidates = [
    path.join(PLUGIN_DIR, 'runtime_server.json'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'gemini-neko-cockpit', 'neko-cockpit', 'data', 'server_info.json'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'ag-hub-ext-gemini-neko-cockpit', 'neko-cockpit', 'data', 'server_info.json')
  ];
  for (const fp of candidates) {
    const info = readJsonSafe(fp);
    if (info && info.port && (!info.pid || isPidAlive(info.pid))) {
      return info;
    }
  }
  return null;
}

async function ensureSidecarAvailable(sidecarToken) {
  const existing = findRunningSidecar();
  if (existing) return existing;
  if (!SIDECAR_SERVER_PATH) return null;
  try {
    const { AgyCockpitServer } = require(SIDECAR_SERVER_PATH);
    if (!AgyCockpitServer) return null;
    const srv = new AgyCockpitServer({
      port: 0,
      token: sidecarToken
    });
    await srv.start();
    embeddedSidecar = srv;
    return { host: '127.0.0.1', port: srv.port, token: sidecarToken, pid: process.pid };
  } catch (err) {
    console.error('[neko-mac-bridge] Embedded sidecar init warning:', err && err.message ? err.message : err);
    return null;
  }
}

// ---- 3. Active Conversation Auto-Detection (no DOM injection required!) ----
let pinnedConvId = '';
let activeConvCache = { convId: '', checkedAt: 0 };
const subagentCache = new Map(); // convId -> { mtimeMs, isSubagent }

function isSubagentTranscript(convId, tp, st) {
  const cached = subagentCache.get(convId);
  if (cached && cached.mtimeMs === st.mtimeMs) return cached.isSubagent;
  let isSub = false;
  try {
    const fd = fs.openSync(tp, 'r');
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.toString('utf8', 0, bytes);
    const firstLine = head.split('\n')[0] || '';
    if (firstLine.includes('"type":"SYSTEM_MESSAGE"') || firstLine.includes('The following is a <SYSTEM_MESSAGE>')) {
      if (SENDER_UUID_RE.test(firstLine)) isSub = true;
    }
  } catch {}
  if (subagentCache.size > 512) subagentCache.clear();
  subagentCache.set(convId, { mtimeMs: st.mtimeMs, isSubagent: isSub });
  return isSub;
}

function discoverLiveHub() {
  try {
    if (!fs.existsSync(DAEMON_DIR)) return null;
    const files = fs.readdirSync(DAEMON_DIR)
      .filter((n) => n.startsWith('hub_') && n.endsWith('.json'))
      .map((n) => {
        const fp = path.join(DAEMON_DIR, n);
        try { return { fp, mtimeMs: fs.statSync(fp).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of files) {
      const info = readJsonSafe(f.fp);
      if (info && info.csrfToken && (info.httpPort || info.httpsPort) && isPidAlive(info.pid)) {
        return info;
      }
    }
  } catch {}
  return null;
}

function postHubJson(hub, method, bodyObj) {
  return new Promise((resolve) => {
    const useHttps = !hub.httpPort && Boolean(hub.httpsPort);
    const port = hub.httpPort || hub.httpsPort;
    if (!port) return resolve(null);
    const mod = useHttps ? https : http;
    const payload = JSON.stringify(bodyObj || {});
    const req = mod.request({
      hostname: '127.0.0.1',
      port: Number(port),
      path: `/exa.language_server_pb.LanguageServerService/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'x-codeium-csrf-token': hub.csrfToken
      },
      timeout: 1500,
      ...(useHttps ? { rejectUnauthorized: false } : {})
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return resolve(null);
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.write(payload);
    req.end();
  });
}

function scanLatestBrainConvId() {
  try {
    if (!fs.existsSync(BRAIN_DIR)) return '';
    const dirents = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
    let bestId = '';
    let bestMtime = 0;
    for (const d of dirents) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue;
      const cid = d.name.toLowerCase();
      if (!UUID_RE.test(cid)) continue;
      const tp = path.join(BRAIN_DIR, cid, '.system_generated', 'logs', 'transcript.jsonl');
      let st;
      try { st = fs.statSync(tp); } catch { continue; }
      if (!st || !st.isFile()) continue;
      if (st.mtimeMs <= bestMtime) continue;
      if (isSubagentTranscript(cid, tp, st)) continue;
      bestMtime = st.mtimeMs;
      bestId = cid;
    }
    return bestId;
  } catch {
    return '';
  }
}

async function detectActiveConvId(force = false) {
  if (pinnedConvId && UUID_RE.test(pinnedConvId)) return pinnedConvId;
  const now = Date.now();
  if (!force && now - activeConvCache.checkedAt < 1000 && activeConvCache.convId) {
    return activeConvCache.convId;
  }
  activeConvCache.checkedAt = now;

  let chosen = '';
  try {
    const hub = discoverLiveHub();
    if (hub) {
      const trajRes = await postHubJson(hub, 'GetAllCascadeTrajectories', { excludeSubtrajectories: true });
      const summaries = trajRes && trajRes.trajectorySummaries && typeof trajRes.trajectorySummaries === 'object'
        ? trajRes.trajectorySummaries
        : null;
      if (summaries) {
        let bestRunning = { id: '', ms: 0 };
        let bestRecent = { id: '', ms: 0 };
        for (const [rawId, s] of Object.entries(summaries)) {
          const cid = String(rawId || '').trim().toLowerCase();
          if (!UUID_RE.test(cid) || !s || typeof s !== 'object' || s.killed) continue;
          const tp = path.join(BRAIN_DIR, cid, '.system_generated', 'logs', 'transcript.jsonl');
          let st = null;
          try { if (fs.existsSync(tp)) st = fs.statSync(tp); } catch {}
          if (st && isSubagentTranscript(cid, tp, st)) continue;
          const lmt = s.lastModifiedTime ? (Date.parse(s.lastModifiedTime) || 0) : 0;
          const ms = Math.max(lmt, st ? st.mtimeMs : 0);
          const status = String(s.status || '');
          const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING' || status === 'CASCADE_RUN_STATUS_BUSY';
          if (isRunning && ms >= bestRunning.ms) bestRunning = { id: cid, ms };
          if (ms >= bestRecent.ms) bestRecent = { id: cid, ms };
        }
        chosen = bestRunning.id || bestRecent.id || '';
      }
    }
  } catch {}

  if (!chosen) {
    chosen = scanLatestBrainConvId();
  }
  if (chosen) activeConvCache.convId = chosen;
  return activeConvCache.convId || '';
}

// ---- 4. HTTP Server for WKWebView HUD ----
const AUTH_TOKEN = crypto.randomBytes(24).toString('hex');
const SIDECAR_TOKEN = crypto.randomBytes(16).toString('hex');

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBodyJson(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function isAuthorized(req, urlObj) {
  const hdr = req.headers['x-neko-token'];
  const q = urlObj.searchParams.get('token');
  return hdr === AUTH_TOKEN || q === AUTH_TOKEN;
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const p = urlObj.pathname;

    if (!isAuthorized(req, urlObj)) {
      sendJson(res, 403, { ok: false, error: 'Unauthorized' });
      return;
    }

    if (req.method === 'GET' && (p === '/' || p === '/hud.html')) {
      let html = fs.readFileSync(HUD_HTML_PATH, 'utf8');
      html = html.replace(/__NEKO_TOKEN__/g, AUTH_TOKEN);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && p === '/preload_hud.js') {
      const js = fs.readFileSync(PRELOAD_HUD_PATH, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(js);
      return;
    }

    if (req.method === 'GET' && p === '/api/mac/active-conv') {
      const force = urlObj.searchParams.get('refresh') === '1';
      const convId = await detectActiveConvId(force);
      sendJson(res, 200, { ok: true, convId, pinnedConvId });
      return;
    }

    if (req.method === 'POST' && p === '/api/mac/pin-conv') {
      const body = await readBodyJson(req);
      const cid = typeof body.convId === 'string' ? body.convId.trim().toLowerCase() : '';
      pinnedConvId = UUID_RE.test(cid) ? cid : '';
      if (pinnedConvId) activeConvCache = { convId: pinnedConvId, checkedAt: Date.now() };
      sendJson(res, 200, { ok: true, pinnedConvId });
      return;
    }

    if (req.method === 'GET' && p === '/api/mac/ui-url') {
      const info = findRunningSidecar() || (await ensureSidecarAvailable(SIDECAR_TOKEN));
      if (info && info.port) {
        const qs = info.token ? `?token=${encodeURIComponent(info.token)}` : '';
        sendJson(res, 200, { ok: true, url: `http://${info.host || '127.0.0.1'}:${info.port}/ui.html${qs}` });
      } else {
        sendJson(res, 200, { ok: false, url: '' });
      }
      return;
    }

    if (req.method === 'POST' && p.startsWith('/ipc/')) {
      const channel = decodeURIComponent(p.slice(5));
      const handler = ipcHandlers.get(channel);
      if (!handler) {
        sendJson(res, 404, { ok: false, error: `Unknown IPC channel: ${channel}` });
        return;
      }
      const body = await readBodyJson(req);
      const args = Array.isArray(body.args) ? body.args : [];
      if (typeof body.pickedFilePath === 'string' && body.pickedFilePath.trim()) {
        pendingPickedFilePath = body.pickedFilePath.trim();
      } else {
        pendingPickedFilePath = null;
      }
      const result = await handler({}, ...args);
      pendingPickedFilePath = null;
      sendJson(res, 200, { ok: true, result });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }
});

async function startAll() {
  await ensureSidecarAvailable(SIDECAR_TOKEN);
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : 0;
    process.stdout.write(`READY ${JSON.stringify({ port, token: AUTH_TOKEN })}\n`);
  });
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => {});
  const p = embeddedSidecar ? embeddedSidecar.stop().catch(() => {}) : Promise.resolve();
  Promise.race([p, new Promise((r) => setTimeout(r, 800))]).finally(() => process.exit(0));
}

process.stdin.resume();
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

startAll().catch((err) => {
  console.error('[neko-mac-bridge] Fatal:', err);
  process.exit(1);
});
