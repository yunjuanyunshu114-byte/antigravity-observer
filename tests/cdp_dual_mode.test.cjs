'use strict';

// Prevent parent IDE conversation env var from leaking into isolated test servers
delete process.env.ANTIGRAVITY_CONVERSATION_ID;

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync, execFile, spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const REPO_ASSETS_DIR = path.join(REPO_ROOT, 'assets');
const PRELOAD_HUD_PATH = path.join(REPO_ROOT, 'hud', 'preload_hud.js');
const MAIN_BRIDGE_PATH = path.join(REPO_ROOT, 'hud', 'main_bridge.js');
const UI_HTML_PATH = path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'ui.html');

const { AgyCockpitServer, HudHostBridge } = require(path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'server.cjs'));
const { getBase64AssetCacheStats } = require(path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'hud_host_bridge.cjs'));
const {
  CdpHudInjector,
  selectHostPageTargets,
  inspectAsarHudPatch,
  parseWindowsTasklistPids,
  parseWindowsNetstatListeningPorts,
  parsePsProcessListOutput,
  parseListeningPortsFromSs,
  parseListeningPortsFromLsof,
  patchLinuxDesktopEntryContent,
  unpatchLinuxDesktopEntryContent
} = require(path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'cdp_injector.cjs'));
const { readAsarLayout, patchAsarArchive, validateAsarCandidate } = require(path.join(REPO_ROOT, 'src', 'asar_patcher.js'));

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const HUD_BEGIN = '// ===== GEMINI_NEKO_HUD_BEGIN =====';
const HUD_END = '// ===== GEMINI_NEKO_HUD_END =====';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `neko-cdp-${prefix}-`));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function createIsolatedServer(baseDir, extraOpts = {}) {
  const pluginDir = path.join(baseDir, 'plugin');
  const appDataDir = path.join(baseDir, 'appData');
  const dataDir = path.join(baseDir, 'data');
  const projectsDir = path.join(baseDir, 'projects');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });

  const server = new AgyCockpitServer({
    port: 0,
    token: 'test-suite-token',
    pluginDir,
    appDataDir,
    dataDir,
    projectsDir,
    bundledAssetsDir: REPO_ASSETS_DIR,
    isolatedAssets: true,
    syncBundledAssets: false,
    ...extraOpts
  });
  // Isolate all quota/baseline storage inside temp dir (never touch real ~/.gemini)
  server.getQuotaStoragePaths = () => ({
    baselinesPath: path.join(pluginDir, 'turn_baselines.json'),
    logPath: path.join(pluginDir, 'prompt_quota_log.json'),
    accountQuotasPath: path.join(pluginDir, 'account_quotas.json')
  });
  server.accountQuotasMap = {};
  server.trajectoriesInitialSyncDone = true;
  server.syncTrajectoriesFromLanguageServer = async () => false;
  server.refreshQuotaSummary = async () => null;
  server.refreshUserPlanAsync = async () => null;
  server.getModelsCatalog = async () => ({ models: [], defaultModelEnum: '' });
  server.runDiagnostics = async () => null;

  const origStop = server.stop.bind(server);
  server.stop = async () => {
    try { server.server && server.server.closeAllConnections && server.server.closeAllConnections(); } catch {}
    await origStop();
  };
  return { server, pluginDir };
}

// ---- Minimal DOM + WebAPI Sandbox for executing real 255KB hud/preload_hud.js ----

function createRealHudSandbox() {
  const winListeners = new Set();
  const docListeners = new Set();
  const activeIntervals = new Set();
  const activeTimers = new Set();

  class EventTargetBox {
    constructor(tracker = null) {
      this._listeners = [];
      this._tracker = tracker;
    }
    addEventListener(type, fn, opts) {
      if (typeof fn !== 'function') return;
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const once = typeof opts === 'object' && opts ? Boolean(opts.once) : false;
      const signal = typeof opts === 'object' && opts ? opts.signal : null;
      if (signal && signal.aborted) return;
      const entry = { type, fn, capture, once, signal, onAbort: null };
      if (signal && typeof signal.addEventListener === 'function') {
        entry.onAbort = () => this.removeEventListener(type, fn, capture);
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this._listeners.push(entry);
      if (this._tracker) this._tracker.add(entry);
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      for (let i = this._listeners.length - 1; i >= 0; i -= 1) {
        const e = this._listeners[i];
        if (e.type === type && e.fn === fn && e.capture === capture) {
          this._listeners.splice(i, 1);
          if (this._tracker) this._tracker.delete(e);
          if (e.signal && e.onAbort) {
            try { e.signal.removeEventListener('abort', e.onAbort); } catch {}
          }
        }
      }
    }
    dispatchEvent(ev) {
      const event = ev && typeof ev === 'object' ? ev : { type: String(ev || '') };
      if (!event.target) event.target = this;
      if (typeof event.stopPropagation !== 'function') event.stopPropagation = () => {};
      if (typeof event.preventDefault !== 'function') event.preventDefault = () => {};
      for (const e of [...this._listeners].filter((x) => x.type === event.type)) {
        if (e.once) this.removeEventListener(e.type, e.fn, e.capture);
        e.fn.call(this, event);
      }
      return true;
    }
  }

  function matchSingle(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    const core = String(sel || '').replace(/:not\([^)]+\)/g, '').trim();
    if (!core) return true;
    const tagMatch = core.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    if (tagMatch && el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    for (const m of core.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
      if (el.id !== m[1]) return false;
    }
    for (const m of core.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
      if (!el.classList.contains(m[1])) return false;
    }
    for (const m of core.matchAll(/\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g)) {
      const actual = el.getAttribute(m[1]);
      if (actual === null) return false;
      if (m[2] !== undefined && actual !== m[2]) return false;
    }
    return true;
  }

  class El extends EventTargetBox {
    constructor(tag, doc) {
      super(null);
      this.nodeType = 1;
      this.tagName = String(tag || 'div').toUpperCase();
      this.ownerDocument = doc;
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this._cls = new Set();
      this._innerHTML = '';
      this.style = {
        setProperty() {},
        getPropertyValue() { return ''; },
        removeProperty() {},
        display: ''
      };
      this.classList = {
        add: (...a) => { for (const c of a) if (c) this._cls.add(c); },
        remove: (...a) => { for (const c of a) this._cls.delete(c); },
        contains: (c) => this._cls.has(c),
        toggle: (c, f) => {
          const next = f !== undefined ? Boolean(f) : !this._cls.has(c);
          if (next) this._cls.add(c);
          else this._cls.delete(c);
          return next;
        }
      };
      const self = this;
      this.dataset = new Proxy({}, {
        get(_, prop) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
          return self.attrs.get(attr);
        },
        set(_, prop, val) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
          self.attrs.set(attr, String(val));
          return true;
        },
        deleteProperty(_, prop) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
          self.attrs.delete(attr);
          return true;
        }
      });
    }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.attrs.set('id', String(v || '')); }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v || '');
      this.children = [];
      const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
      const stack = [];
      let m;
      while ((m = tagRe.exec(this._innerHTML)) !== null) {
        const full = m[0];
        const tag = m[1].toLowerCase();
        const isClose = full.startsWith('</');
        const isSelf = full.endsWith('/>') || ['img', 'input', 'br', 'hr', 'path', 'circle', 'ellipse', 'stop'].includes(tag);
        if (isClose) {
          for (let i = stack.length - 1; i >= 0; i -= 1) {
            if (stack[i].tagName.toLowerCase() === tag) { stack.length = i; break; }
          }
          continue;
        }
        const el = this.ownerDocument.createElement(tag);
        for (const am of (m[2] || '').matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
          el.setAttribute(am[1], am[2] ?? am[3] ?? am[4] ?? '');
        }
        if (stack.length > 0) stack[stack.length - 1].appendChild(el);
        else this.appendChild(el);
        if (!isSelf) stack.push(el);
      }
    }
    setAttribute(k, v) {
      this.attrs.set(String(k), String(v ?? ''));
      if (k === 'class') this._cls = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    getAttribute(k) { return this.attrs.has(String(k)) ? this.attrs.get(String(k)) : null; }
    hasAttribute(k) { return this.attrs.has(String(k)); }
    removeAttribute(k) { this.attrs.delete(String(k)); }
    appendChild(ch) {
      if (!ch) return ch;
      if (ch.parentElement) ch.remove();
      ch.parentElement = this;
      this.children.push(ch);
      return ch;
    }
    insertAdjacentElement(pos, el) {
      if (!el || !this.parentElement) return el;
      if (el.parentElement) el.remove();
      const sibs = this.parentElement.children;
      const idx = sibs.indexOf(this);
      if (idx < 0) return el;
      el.parentElement = this.parentElement;
      if (pos === 'afterend') sibs.splice(idx + 1, 0, el);
      else if (pos === 'beforebegin') sibs.splice(idx, 0, el);
      return el;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    closest(sel) {
      let cur = this;
      while (cur) { if (matchSingle(cur, sel)) return cur; cur = cur.parentElement; }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
      const walk = (node) => {
        for (const ch of node.children) {
          if (parts.some((p) => matchSingle(ch, p.split(/\s+/).pop()))) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getBoundingClientRect() { return { left: 100, top: 680, width: 640, height: 60, right: 740, bottom: 740 }; }
    focus() {}
    blur() {}
  }

  class Doc extends EventTargetBox {
    constructor() {
      super(docListeners);
      this.readyState = 'complete';
      this.hidden = false;
      this.documentElement = new El('html', this);
      this.head = new El('head', this);
      this.body = new El('body', this);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      const inputBox = this.createElement('div');
      inputBox.setAttribute('data-testid', 'agent-input-box');
      this.body.appendChild(inputBox);
    }
    createElement(tag) { return new El(tag, this); }
    getElementById(id) {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const ch of n.children) { const h = walk(ch); if (h) return h; }
        return null;
      };
      return walk(this.documentElement);
    }
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
    querySelector(sel) { return this.documentElement.querySelector(sel); }
  }

  const doc = new Doc();
  const win = new EventTargetBox(winListeners);
  win.document = doc;
  win.innerWidth = 1280;
  win.innerHeight = 800;
  win.location = { href: 'http://127.0.0.1:4200/workbench', origin: 'http://127.0.0.1:4200', pathname: '/workbench', search: '', hash: '' };
  win.history = { pushState() {}, replaceState() {} };
  win.navigator = { clipboard: { writeText: async () => {} } };
  win.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' });
  win.performance = { now: () => Date.now() };
  win.CustomEvent = class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
  win.electronNative = { wcvBrowser: { setPortalOverlayOpen: () => Promise.resolve(true) } };
  win.requestAnimationFrame = (cb) => trackedSetTimeout(() => cb(Date.now()), 0);
  win.cancelAnimationFrame = (id) => trackedClearTimeout(id);

  let sandboxClosed = false;
  const realSetTimeout = setTimeout;
  const realClearTimeout = clearTimeout;
  const realSetInterval = setInterval;
  const realClearInterval = clearInterval;

  const uncaughtErrors = [];
  function trackedSetTimeout(fn, ms, ...args) {
    const id = realSetTimeout(() => {
      activeTimers.delete(id);
      if (!sandboxClosed) {
        try { fn(...args); } catch (err) { uncaughtErrors.push(err); }
      }
    }, ms);
    if (typeof id.unref === 'function') id.unref();
    activeTimers.add(id);
    return id;
  }
  function trackedClearTimeout(id) { activeTimers.delete(id); realClearTimeout(id); }
  function trackedSetInterval(fn, ms, ...args) {
    const id = realSetInterval(() => {
      if (!sandboxClosed) {
        try { fn(...args); } catch (err) { uncaughtErrors.push(err); }
      }
    }, ms);
    if (typeof id.unref === 'function') id.unref();
    activeIntervals.add(id);
    return id;
  }
  function trackedClearInterval(id) { activeIntervals.delete(id); realClearInterval(id); }

  const sandboxFetch = (u, o) => {
    if (sandboxClosed) return new Promise(() => {});
    return globalThis.fetch(u, o);
  };

  Object.assign(win, {
    document: doc,
    location: win.location,
    history: win.history,
    navigator: win.navigator,
    getComputedStyle: win.getComputedStyle,
    performance: win.performance,
    CustomEvent: win.CustomEvent,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    AbortController,
    AbortSignal,
    URL,
    URLSearchParams,
    fetch: sandboxFetch,
    console,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Promise,
    Error,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Uint8Array,
    Buffer,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64')
  });
  win.window = win;
  win.top = win;
  win.self = win;
  win.globalThis = win;

  const ctx = vm.createContext(win);
  const cleanup = () => {
    sandboxClosed = true;
    for (const id of [...activeTimers]) realClearTimeout(id);
    for (const id of [...activeIntervals]) realClearInterval(id);
    activeTimers.clear();
    activeIntervals.clear();
  };

  return { ctx, win, doc, winListeners, docListeners, activeIntervals, uncaughtErrors, cleanup };
}

// ---- RFC 6455 Mock CDP Server running real expressions inside VM sandbox ----

function decodeClientWsFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = Boolean(buf[1] & 0x80);
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  const mLen = masked ? 4 : 0;
  if (buf.length < off + mLen + len) return null;
  const mask = masked ? buf.subarray(off, off + 4) : null;
  const payload = Buffer.from(buf.subarray(off + mLen, off + mLen + len));
  if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
  return { opcode, payload, totalLen: off + mLen + len };
}

function encodeServerWsText(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length <= 65535) {
    const h = Buffer.alloc(4);
    h[0] = 0x81; h[1] = 126; h.writeUInt16BE(payload.length, 2);
    return Buffer.concat([h, payload]);
  }
  const h = Buffer.alloc(10);
  h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([h, payload]);
}

async function startMockCdpServerForEnv(env, extraTargets = []) {
  const wsSockets = new Set();
  const upgradedPaths = [];
  let port = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === '/json/list' || req.url === '/json') {
      const list = [
        {
          id: 'host-workbench-1',
          type: 'page',
          title: 'Antigravity',
          url: 'http://127.0.0.1:4200/workbench',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/host-workbench-1`
        },
        ...extraTargets.map((t) => ({
          ...t,
          webSocketDebuggerUrl: t.webSocketDebuggerUrl || `ws://127.0.0.1:${port}/devtools/page/${t.id}`
        }))
      ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(list));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  srv.on('upgrade', (req, socket) => {
    upgradedPaths.push(req.url);
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let acc = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      while (acc.length >= 2) {
        const frame = decodeClientWsFrame(acc);
        if (!frame) break;
        acc = acc.subarray(frame.totalLen);
        if (frame.opcode === 0x8) { socket.end(); return; }
        if (frame.opcode !== 0x1) continue;
        let msg = null;
        try { msg = JSON.parse(frame.payload.toString('utf8')); } catch {}
        if (!msg || msg.method !== 'Runtime.evaluate') continue;
        const expr = String((msg.params && msg.params.expression) || '');
        let value = null;
        let exceptionDetails = null;
        try {
          if (req.url.includes('non-host-local')) {
            value = { isHost: false, reason: 'no_electron_native' };
          } else {
            value = vm.runInContext(expr, env.ctx, { filename: 'cdp_eval.js' });
          }
        } catch (err) {
          exceptionDetails = { text: err && err.message ? err.message : String(err) };
        }
        const reply = exceptionDetails
          ? JSON.stringify({ id: msg.id, result: { exceptionDetails } })
          : JSON.stringify({ id: msg.id, result: { result: { type: typeof value, value } } });
        socket.write(encodeServerWsText(reply));
      }
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  port = srv.address().port;

  return {
    port,
    upgradedPaths,
    stop: async () => {
      for (const s of wsSockets) { try { s.destroy(); } catch {} }
      wsSockets.clear();
      try { srv.closeAllConnections?.(); } catch {}
      await new Promise((resolve) => srv.close(resolve));
    }
  };
}

function buildMinimalAsarBuffer(filesMap) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [relPath, rawContent] of Object.entries(filesMap)) {
    const buf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent), 'utf8');
    const parts = relPath.split('/');
    let node = header;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!node.files[parts[i]]) node.files[parts[i]] = { files: {} };
      node = node.files[parts[i]];
    }
    node.files[parts[parts.length - 1]] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const alignedJsonSize = Math.ceil(jsonBuf.length / 4) * 4;
  const headerSize2 = 4 + alignedJsonSize;
  const headerSize = 4 + headerSize2;
  const pre = Buffer.alloc(16 + alignedJsonSize);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(headerSize, 4);
  pre.writeUInt32LE(headerSize2, 8);
  pre.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(pre, 16);
  return Buffer.concat([pre, ...chunks]);
}

// =========================================================================
// Suite 1: Preferences, HudHostBridge Parity, Upload Boundaries & Dedup
// =========================================================================
test('Suite 1: HudHostBridge prefs defaults/persistence, 6MB frame & 8MB audio boundaries, and 15s turn dedup', async (t) => {
  const dir = makeTempDir(t, 'suite1');
  const { server, pluginDir } = createIsolatedServer(dir, { cdpInjector: false });
  await server.start();
  t.after(() => server.stop());

  const bridge = server.hudBridge;

  // 1. Legacy v1.5.2 prefs without cdp fields -> defaults to true (Scheme B)
  fs.writeFileSync(path.join(pluginDir, 'hud_prefs.json'), JSON.stringify({ prefsVersion: 2, skin: 'heterochromia' }), 'utf8');
  const upgraded = bridge.loadPrefs();
  assert.equal(upgraded.cdpInjectionEnabled, true);
  assert.equal(upgraded.cdpAutoPatchShortcuts, true);
  assert.equal(upgraded.skin, 'heterochromia');

  // Explicit false persists idempotently
  const savedFalse = bridge.savePrefs({ cdpInjectionEnabled: false, cdpAutoPatchShortcuts: false });
  assert.equal(savedFalse.cdpInjectionEnabled, false);
  assert.equal(savedFalse.cdpAutoPatchShortcuts, false);
  assert.equal(bridge.loadPrefs().cdpInjectionEnabled, false);
  bridge.savePrefs({ cdpInjectionEnabled: true, cdpAutoPatchShortcuts: true });

  // 2. Custom frame upload: valid .webp, illegal .svg rejected, >6MB rejected, reset works
  const okImg = bridge.uploadCustomFrame({
    frameKey: 'idle',
    fileName: 'custom.webp',
    dataUrl: `data:image/webp;base64,${Buffer.from('RIFF1234WEBPtest').toString('base64')}`
  });
  assert.equal(okImg.ok, true);
  assert.equal(fs.existsSync(path.join(pluginDir, 'assets', 'custom', 'idle.webp')), true);

  const badExt = bridge.uploadCustomFrame({
    frameKey: 'idle',
    fileName: 'evil.svg',
    dataBase64: Buffer.from('<svg></svg>').toString('base64')
  });
  assert.equal(badExt.ok, false);

  const bigImg = bridge.uploadCustomFrame({
    frameKey: 'eat',
    fileName: 'huge.png',
    dataBase64: Buffer.alloc(6 * 1024 * 1024 + 16, 1).toString('base64')
  });
  assert.equal(bigImg.ok, false);

  const resetImg = bridge.resetCustomFrames({ frameKey: 'idle' });
  assert.equal(resetImg.ok, true);
  assert.equal(fs.existsSync(path.join(pluginDir, 'assets', 'custom', 'idle.webp')), false);

  // 3. Custom audio upload via HTTP: valid .wav sets soundSet='custom', >8MB returns clean JSON (no ECONNRESET)
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'test-suite-token' };

  const okAudioRes = await fetch(`${baseUrl}/api/hud/upload-audio`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      slot: 'press',
      fileName: 'boop.wav',
      dataBase64: Buffer.from('RIFF0000WAVEfmt test').toString('base64')
    })
  });
  const okAudio = await okAudioRes.json();
  assert.equal(okAudio.ok, true);
  assert.equal(okAudio.prefs.soundSet, 'custom');

  // >8MB audio base64 (~11.3MB JSON payload) must NOT throw ECONNRESET; returns clean JSON { ok: false }
  const overAudioRes = await fetch(`${baseUrl}/api/hud/upload-audio`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      slot: 'release',
      fileName: 'too_big.wav',
      dataBase64: Buffer.alloc(8 * 1024 * 1024 + 64, 2).toString('base64')
    })
  });
  assert.equal(overAudioRes.status, 200);
  const overAudio = await overAudioRes.json();
  assert.equal(overAudio.ok, false);

  const resetAud = bridge.resetCustomAudio({ slot: '' });
  assert.equal(resetAud.ok, true);

  // 4. recordTurnQuota 15s deduplication
  const now = Date.now();
  bridge.recordTurnQuota({ convId: '11111111-1111-1111-1111-111111111111', delta5h: 1.5, deltaTokens: 500, at: now });
  bridge.recordTurnQuota({ convId: '11111111-1111-1111-1111-111111111111', delta5h: 1.5, deltaTokens: 500, at: now + 5000 });
  const log = JSON.parse(fs.readFileSync(path.join(pluginDir, 'prompt_quota_log.json'), 'utf8'));
  assert.equal(log.length, 1, 'Duplicate turn quota within 15s should be deduplicated');
});

// =========================================================================
// Suite 2: 3-Tier CDP Port Discovery, Process Parsers & Target Allowlist
// =========================================================================
test('Suite 2: 3-tier CDP port discovery, OS parsers, Linux desktop patcher & Target allowlist (0 external leaks)', async (t) => {
  const dir = makeTempDir(t, 'suite2');
  const portFile = path.join(dir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, '21885\n/devtools/browser/abc\n', 'utf8');

  const injector = new CdpHudInjector({
    pluginDir: dir,
    devToolsActivePortPaths: [portFile],
    processPortScanner: async () => [22999]
  });

  // Tier 1: DevToolsActivePort
  const t1 = await injector.discoverCdpPorts({ allowProcessScan: false });
  assert.equal(t1[0].port, 21885);
  assert.equal(t1[0].source, 'devtools_active_port');

  // Simulate persisted working port, then secondary no-arg launch deletes DevToolsActivePort -> Tier 2 recovers!
  injector._writePersistedPort(21885);
  fs.rmSync(portFile, { force: true });
  injector.lastWorkingPort = null;
  const t2 = await injector.discoverCdpPorts({ allowProcessScan: false });
  assert.equal(t2[0].port, 21885);
  assert.equal(t2[0].source, 'disk_cache');

  // Tier 3: Process scan fallback when cache also absent
  fs.rmSync(injector.lastPortCachePath, { force: true });
  injector.lastPersistedPort = null;
  const t3 = await injector.discoverCdpPorts({ allowProcessScan: true });
  assert.equal(t3[0].port, 22999);
  assert.equal(t3[0].source, 'process_scan');

  // OS Process Port Parsers
  const winPids = parseWindowsTasklistPids('"Antigravity.exe","4120","Console","1","120,000 K"\r\n"node.exe","9000","Console","1","10,000 K"\r\n');
  assert.equal(winPids.has(4120), true);
  assert.equal(winPids.has(9000), false);
  const winPorts = parseWindowsNetstatListeningPorts('  TCP    127.0.0.1:21885    0.0.0.0:0    LISTENING    4120\r\n  TCP    0.0.0.0:8080    0.0.0.0:0    LISTENING    9000\r\n', winPids);
  assert.deepEqual(winPorts, [21885]);

  const unixProcs = parsePsProcessListOutput('  500 /opt/Antigravity/antigravity --remote-debugging-port=0\n  501 /opt/Antigravity/antigravity --type=renderer\n');
  assert.equal(unixProcs.filter((p) => !p.isHelper).length, 1);
  assert.deepEqual(parseListeningPortsFromSs('LISTEN 0 128 127.0.0.1:24567 0.0.0.0:* users:(("antigravity",pid=500,fd=12))\n', [500]), [24567]);
  assert.deepEqual(parseListeningPortsFromLsof('p500\ncantigravity\nn127.0.0.1:24568\n', [500]), [24568]);

  // Linux .desktop patcher idempotency
  const patchedDesk = patchLinuxDesktopEntryContent('[Desktop Entry]\nName=Antigravity\nExec=/opt/Antigravity/antigravity %U\n');
  assert.equal(patchedDesk.changed, true);
  assert.match(patchedDesk.content, /--remote-debugging-port=0 --remote-debugging-address=127\.0\.0\.1/);
  assert.equal(patchLinuxDesktopEntryContent(patchedDesk.content).changed, false);

  // Target allowlist: strictly blocks external websites, devtools://, about:blank, Sidecar own port
  const mixedTargets = [
    { id: 'host1', type: 'page', url: 'http://127.0.0.1:4200/workbench', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/host1' },
    { id: 'ext1', type: 'page', url: 'https://example.com/login', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ext1' },
    { id: 'dev1', type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/dev1' },
    { id: 'blank1', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/blank1' },
    { id: 'sidecar1', type: 'page', url: 'http://127.0.0.1:8091/ui.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sidecar1' },
    { id: 'worker1', type: 'service_worker', url: 'http://127.0.0.1:4200/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/worker1' }
  ];
  const selected = selectHostPageTargets(mixedTargets, 9222, [8091]);
  assert.deepEqual(selected.map((x) => x.id), ['host1'], 'Only host workbench page may be selected');
});

// =========================================================================
// Suite 3: Mock CDP Server + Real AgyCockpitServer + Real preload_hud.js E2E
// =========================================================================
test('Suite 3: E2E CDP inject + token wipe, ASAR yield, token rotation hot-swap & toggle-off hot-unload', async (t) => {
  const dir = makeTempDir(t, 'suite3');
  const env = createRealHudSandbox();
  t.after(() => env.cleanup());

  const mockCdp = await startMockCdpServerForEnv(env, [
    { id: 'ext-browser', type: 'page', url: 'https://news.ycombinator.com/' },
    { id: 'non-host-local', type: 'page', url: 'http://127.0.0.1:4300/local-preview' }
  ]);
  t.after(() => mockCdp.stop());

  const portFile = path.join(dir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, `${mockCdp.port}\n/devtools/browser/test\n`, 'utf8');

  const { server } = createIsolatedServer(dir, {
    cdpOptions: {
      devToolsActivePortPaths: [portFile],
      pollIntervalMs: 60000,
      processPortScanner: async () => [],
      shortcutDirs: [path.join(dir, 'empty_shortcuts')]
    }
  });
  server.cdpInjector.ensureCdpLaunchShortcuts = async () => ({ platform: process.platform, supported: true, checked: 0, patched: 0, alreadyOk: 0, items: [] });

  await server.start();
  t.after(() => server.stop());

  // 1. First injection over real 64-bit RFC 6455 WS with real ~255KB hud/preload_hud.js
  const st1 = await server.cdpInjector.tickOnce();
  await sleep(120);
  assert.equal(st1.state, 'active');
  assert.equal(st1.injectedTargets, 1);
  assert.equal(mockCdp.upgradedPaths.some((p) => p.includes('ext-browser')), false, 'Must NEVER open WS to external website');
  assert.equal(env.win.__NEKO_CDP_BOOT__, undefined, 'Plaintext __NEKO_CDP_BOOT__ token must be destroyed immediately');
  assert.ok(env.doc.getElementById('gemini-neko-pet-root'), '#gemini-neko-pet-root must be mounted');
  assert.ok(env.doc.getElementById('gemini-neko-stats-bar'), '#gemini-neko-stats-bar must be mounted');
  assert.equal(env.doc.documentElement.dataset.geminiNekoHudMode, 'cdp');
  const firstSig = env.win.__GEMINI_NEKO_CDP_SIG__;
  assert.ok(firstSig && firstSig.length === 12);

  // 2. Token rotation -> instanceSig changes -> hot-swap replaces old CDP instance cleanly
  server.token = 'rotated-token-v2';
  const st2 = await server.cdpInjector.tickOnce();
  await sleep(100);
  assert.equal(st2.state, 'active');
  assert.notEqual(env.win.__GEMINI_NEKO_CDP_SIG__, firstSig, 'Token rotation should update __GEMINI_NEKO_CDP_SIG__');
  assert.equal(env.activeIntervals.size, 1, 'Old interval must be disposed during hot-swap (no duplicate timers)');

  // 3. Toggle cdpInjectionEnabled: false via HTTP -> immediate __GEMINI_NEKO_HUD_DISPOSE__() hot-unload
  const offRes = await fetch(`http://127.0.0.1:${server.port}/api/hud/prefs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': server.token },
    body: JSON.stringify({ cdpInjectionEnabled: false })
  });
  assert.equal(offRes.status, 200);
  await sleep(80);
  assert.equal(server.cdpInjector.getStatus().state, 'disabled');
  assert.equal(Boolean(env.doc.getElementById('gemini-neko-pet-root')), false, 'Hot-unload must remove #gemini-neko-pet-root');
  assert.equal(Boolean(env.doc.getElementById('gemini-neko-stats-bar')), false, 'Hot-unload must remove #gemini-neko-stats-bar');
  assert.equal(env.winListeners.size, 0, 'Hot-unload must leave 0 window listeners');
  assert.equal(env.docListeners.size, 0, 'Hot-unload must leave 0 document listeners');
  assert.equal(env.activeIntervals.size, 0, 'Hot-unload must leave 0 intervals');

  // 4. ASAR yield: simulate app.asar patch active on window, re-enable CDP -> yields silently without double mount
  env.doc.documentElement.dataset.geminiNekoHudMode = 'asar';
  env.doc.documentElement.setAttribute('data-gemini-neko-hud', 'asar');
  const onRes = await fetch(`http://127.0.0.1:${server.port}/api/hud/prefs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': server.token },
    body: JSON.stringify({ cdpInjectionEnabled: true })
  });
  assert.equal(onRes.status, 200);
  await sleep(80);
  const stYield = server.cdpInjector.getStatus();
  assert.equal(stYield.state, 'yielded_to_asar');
  assert.equal(stYield.yieldedTargets, 1);
  assert.equal(Boolean(env.doc.getElementById('gemini-neko-pet-root')), false, 'CDP must NOT inject when ASAR mode is active');
});

// =========================================================================
// Suite 4: Full Repo Syntax Audit & Original ASAR Patch Zero-Regression
// =========================================================================
test('Suite 4: All repo JS/CJS/ui.html syntax valid & original app.asar patch/validate/strip chain zero-regression', (t) => {
  const dir = makeTempDir(t, 'suite4');

  // 1. node --check on all tracked .js / .cjs files
  const jsFiles = [
    'setup.cjs',
    path.join('src', 'asar_patcher.js'),
    path.join('hud', 'main_bridge.js'),
    path.join('hud', 'preload_hud.js'),
    path.join('sidecars', 'neko-cockpit', 'server.cjs'),
    path.join('sidecars', 'neko-cockpit', 'hud_host_bridge.cjs'),
    path.join('sidecars', 'neko-cockpit', 'cdp_injector.cjs'),
    path.join('tests', 'cdp_dual_mode.test.cjs')
  ];
  for (const rel of jsFiles) {
    const abs = path.join(REPO_ROOT, rel);
    assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' }), `Syntax check failed: ${rel}`);
  }

  // ui.html inline script syntax check
  const rawUi = fs.readFileSync(UI_HTML_PATH, 'utf8');
  const scriptMatches = [...rawUi.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length > 0);
  assert.doesNotThrow(() => new vm.Script(scriptMatches[scriptMatches.length - 1][1], { filename: 'ui.html' }));

  // 2. Synthetic ASAR archive patch + validate + syntax check + strip round-trip (preserving AG_ZH)
  const origAsar = path.join(dir, 'orig.asar');
  const patchedAsar = path.join(dir, 'patched.asar');
  const strippedAsar = path.join(dir, 'stripped.asar');

  const sourceFiles = {
    'package.json': '{"name":"antigravity","version":"2.35.2"}\n',
    'dist/main.js': '// AG_ZH_BEGIN:engine\nconsole.log("host main");\n',
    'dist/preload.js': '// AG_ZH_BEGIN:engine\nconsole.log("host preload");\n'
  };
  fs.writeFileSync(origAsar, buildMinimalAsarBuffer(sourceFiles));

  const mainBridgeSrc = fs.readFileSync(MAIN_BRIDGE_PATH, 'utf8').trim();
  const preloadHudSrc = fs.readFileSync(PRELOAD_HUD_PATH, 'utf8').trim();

  const modified = patchAsarArchive(
    origAsar,
    patchedAsar,
    new Map([
      ['dist/main.js', (orig) => `${orig.trimEnd()}\n\n${mainBridgeSrc}\n`],
      ['dist/preload.js', (orig) => `${orig.trimEnd()}\n\n${preloadHudSrc}\n`]
    ])
  );
  assert.equal(modified.has('dist/main.js'), true);
  assert.equal(modified.has('dist/preload.js'), true);

  // Validate candidate integrity & markers
  assert.doesNotThrow(() => {
    validateAsarCandidate(
      origAsar,
      patchedAsar,
      ['dist/main.js', 'dist/preload.js'],
      [
        { file: 'dist/main.js', marker: HUD_BEGIN },
        { file: 'dist/main.js', marker: 'AG_ZH_BEGIN:engine' },
        { file: 'dist/preload.js', marker: HUD_BEGIN },
        { file: 'dist/preload.js', marker: 'AG_ZH_BEGIN:engine' }
      ]
    );
  });

  // Syntax-check the combined host + injected dist/main.js & dist/preload.js
  for (const [rel, buf] of modified.entries()) {
    const tmpFile = path.join(dir, path.basename(rel));
    fs.writeFileSync(tmpFile, buf);
    assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'pipe' }), `Patched ${rel} must be valid JS`);
  }

  // Strip / uninstall round-trip leaves host + AG_ZH intact and removes HUD markers cleanly
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripRe = new RegExp(`\\n?${escRe(HUD_BEGIN)}[\\s\\S]*?${escRe(HUD_END)}\\n?`, 'g');
  patchAsarArchive(
    patchedAsar,
    strippedAsar,
    new Map([
      ['dist/main.js', (orig) => orig.replace(stripRe, '').trimEnd() + '\n'],
      ['dist/preload.js', (orig) => orig.replace(stripRe, '').trimEnd() + '\n']
    ])
  );
  const afterStrip = readAsarLayout(strippedAsar);
  const strippedMain = afterStrip.files.get('dist/main.js').body.toString('utf8');
  const strippedPreload = afterStrip.files.get('dist/preload.js').body.toString('utf8');
  assert.equal(strippedMain.includes(HUD_BEGIN), false);
  assert.equal(strippedPreload.includes(HUD_BEGIN), false);
  assert.equal(strippedMain.includes('AG_ZH_BEGIN:engine'), true);
  assert.equal(strippedPreload.includes('AG_ZH_BEGIN:engine'), true);
});

// =========================================================================
// Suite 5: Security A1 — Auth on All GET/POST APIs, /ui.html Zero Token Leak,
//          CORS Origin Allowlist & DNS-Rebinding Host Guard
// =========================================================================
test('Suite 5: Security A1 — full API token auth, /ui.html zero token leak, strict CORS allowlist & Host guard', async (t) => {
  const dir = makeTempDir(t, 'suite5');
  const { server } = createIsolatedServer(dir, { cdpInjector: false });
  await server.start();
  t.after(() => server.stop());

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const validToken = server.token;

  // Helper using node:http so we can explicitly control Host & Origin headers
  const rawHttpRequest = ({ method = 'GET', reqPath = '/', headers = {}, body = null } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.port,
        path: reqPath,
        method,
        headers
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          });
        });
      });
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });

  // 1. Unauthenticated GET /ui.html, GET / and wrong-token GET /ui.html?token=wrong must NEVER leak server.token or CORS header
  for (const reqPath of ['/', '/ui.html', '/ui.html?token=wrong-token']) {
    const res = await fetch(`${baseUrl}${reqPath}`);
    assert.equal(res.status, 200, `${reqPath} should serve static HTML shell`);
    assert.equal(res.headers.get('access-control-allow-origin'), null, `${reqPath} must not emit ACAO header`);
    const html = await res.text();
    assert.equal(html.includes(validToken), false, `${reqPath} must NEVER leak server.token`);
    assert.match(html, /window\.__SIDECAR_BOOT__=\{"token":"","conversationId":""\};/);
  }

  // 2. Authenticated GET /ui.html?token=<valid> injects boot script BEFORE /preload.js & blocks reflected XSS in conversationId
  const xssConv = encodeURIComponent('</script><script>evil()</script>');
  const authUiRes = await fetch(`${baseUrl}/ui.html?token=${encodeURIComponent(validToken)}&conversationId=${xssConv}`);
  assert.equal(authUiRes.status, 200);
  const authHtml = await authUiRes.text();
  const bootIdx = authHtml.indexOf('window.__SIDECAR_BOOT__=');
  const preloadIdx = authHtml.indexOf('/preload.js');
  assert.ok(bootIdx > 0 && preloadIdx > bootIdx, '__SIDECAR_BOOT__ must be injected before /preload.js');
  assert.equal(authHtml.includes(`"token":"${validToken}"`), true);
  assert.equal(authHtml.includes('</script><script>evil()'), false, 'Invalid conversationId must be sanitized against XSS');

  // 3. ALL GET /api/* routes must enforce validateToken (401 without token, 200 with header or query token)
  const dummyConv = '11111111-1111-1111-1111-111111111111';
  const protectedGetPaths = [
    '/api/status',
    `/api/conversation-details?id=${dummyConv}`,
    `/api/context-breakdown?id=${dummyConv}`,
    `/api/handoff-summary?id=${dummyConv}`,
    '/api/daily-tokens',
    '/api/hud-summary',
    '/api/quota',
    '/api/models',
    '/api/diagnostics',
    '/api/hud/boot',
    '/api/hud/state'
  ];
  for (const p of protectedGetPaths) {
    const unauth = await fetch(`${baseUrl}${p}`);
    assert.equal(unauth.status, 401, `Unauthenticated GET ${p} must return 401`);
    const body = await unauth.json();
    assert.equal(body.error, 'unauthorized');
  }

  const okHeaderStatus = await fetch(`${baseUrl}/api/status`, {
    headers: { 'X-Sidecar-Token': validToken }
  });
  assert.equal(okHeaderStatus.status, 200);
  const okQueryStatus = await fetch(`${baseUrl}/api/status?token=${encodeURIComponent(validToken)}`);
  assert.equal(okQueryStatus.status, 200);

  // 4. External cross-origin requests (Origin: https://evil.example) must be rejected with 403 and zero ACAO header even WITH valid token
  for (const opts of [
    { method: 'OPTIONS', reqPath: '/api/status', headers: { Origin: 'https://evil.example' } },
    { method: 'GET', reqPath: '/ui.html', headers: { Origin: 'https://evil.example' } },
    { method: 'GET', reqPath: '/api/status', headers: { Origin: 'https://evil.example', 'X-Sidecar-Token': validToken } },
    {
      method: 'POST',
      reqPath: '/api/hud/prefs',
      headers: { Origin: 'https://evil.example', 'X-Sidecar-Token': validToken, 'Content-Type': 'application/json' },
      body: '{}'
    }
  ]) {
    const res = await rawHttpRequest(opts);
    assert.equal(res.status, 403, `External origin on ${opts.method} ${opts.reqPath} must return 403`);
    assert.equal(res.headers['access-control-allow-origin'], undefined, 'External origin must never receive ACAO header');
  }

  // 5. Sandboxed iframe Origin: null defense
  // 5a. /ui.html rejects Origin: null with 403
  const nullUi = await rawHttpRequest({ method: 'GET', reqPath: '/ui.html', headers: { Origin: 'null' } });
  assert.equal(nullUi.status, 403);
  assert.equal(nullUi.headers['access-control-allow-origin'], undefined);

  // 5b. Unauthenticated /api/status with Origin: null returns 401 with NO ACAO header
  const nullUnauth = await rawHttpRequest({ method: 'GET', reqPath: '/api/status', headers: { Origin: 'null' } });
  assert.equal(nullUnauth.status, 401);
  assert.equal(nullUnauth.headers['access-control-allow-origin'], undefined);

  // 5c. Authenticated /api/hud/state with Origin: null (file:// or SafeContentFrame blob:) succeeds on OPTIONS & GET
  const nullPreflight = await rawHttpRequest({ method: 'OPTIONS', reqPath: '/api/hud/state', headers: { Origin: 'null' } });
  assert.equal(nullPreflight.status, 204);
  assert.equal(nullPreflight.headers['access-control-allow-origin'], 'null');
  const nullAuth = await rawHttpRequest({
    method: 'GET',
    reqPath: '/api/hud/state',
    headers: { Origin: 'null', 'X-Sidecar-Token': validToken }
  });
  assert.equal(nullAuth.status, 200);
  assert.equal(nullAuth.headers['access-control-allow-origin'], 'null');

  // 5d. On a standalone server with empty token, Origin: null must be rejected with 403
  const noTokDir = makeTempDir(t, 'suite5-notok');
  const { server: noTokServer } = createIsolatedServer(noTokDir, { token: '', cdpInjector: false });
  await noTokServer.start();
  t.after(() => noTokServer.stop());
  const noTokNullRes = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: noTokServer.port,
      path: '/api/status',
      method: 'GET',
      headers: { Origin: 'null' }
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(noTokNullRes.status, 403, 'Empty-token server must reject Origin: null');
  assert.equal(noTokNullRes.headers['access-control-allow-origin'], undefined);

  // 6. Legitimate host origins echo exact Origin (never '*')
  for (const allowedOrigin of ['vscode-file://vscode-app', 'http://127.0.0.1:4200']) {
    const pre = await rawHttpRequest({ method: 'OPTIONS', reqPath: '/api/status', headers: { Origin: allowedOrigin } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], allowedOrigin);
    assert.notEqual(pre.headers['access-control-allow-origin'], '*');

    const ok = await rawHttpRequest({
      method: 'GET',
      reqPath: '/api/status',
      headers: { Origin: allowedOrigin, 'X-Sidecar-Token': validToken }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['access-control-allow-origin'], allowedOrigin);
    assert.equal(ok.headers.vary, 'Origin');
  }

  // 7. DNS-rebinding Host header guard rejects non-loopback Host with 403
  const rebindRes = await rawHttpRequest({
    method: 'GET',
    reqPath: '/api/status',
    headers: {
      Host: 'evil.rebind.example:18856',
      'X-Sidecar-Token': validToken
    }
  });
  assert.equal(rebindRes.status, 403);
  assert.equal(JSON.parse(rebindRes.text).error, 'forbidden_host');
});

// =========================================================================
// Suite 6: Bug B1 + B2 + B3 Regression Tests
// =========================================================================
test('Suite 6a: B1 — CDP discovery skips sidecarPort, does not short-circuit on Chrome/VSCode, and only persists host ports', async (t) => {
  const dir = makeTempDir(t, 'suite6a');
  const { server, pluginDir } = createIsolatedServer(dir, { cdpInjector: false });
  await server.start();
  t.after(() => server.stop());

  const env = createRealHudSandbox();
  t.after(() => env.cleanup());

  // Spy HTTP server acting as Sidecar port probe trap (must NEVER receive /json/list)
  let sidecarJsonListHits = 0;
  const fakeSidecarTrap = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/json')) sidecarJsonListHits += 1;
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => fakeSidecarTrap.listen(0, '127.0.0.1', resolve));
  const trapSidecarPort = fakeSidecarTrap.address().port;
  t.after(() => new Promise((resolve) => fakeSidecarTrap.close(resolve)));

  // Port A: Chrome-like endpoint (/json/list only has external https://example.com -> selectHostPageTargets returns [])
  let portAHits = 0;
  const chromeSrv = http.createServer((req, res) => {
    portAHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      {
        id: 'chrome-ext-1',
        type: 'page',
        title: 'Example',
        url: 'https://example.com/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${chromePort}/devtools/page/chrome-ext-1`
      }
    ]));
  });
  await new Promise((resolve) => chromeSrv.listen(0, '127.0.0.1', resolve));
  const chromePort = chromeSrv.address().port;
  t.after(() => new Promise((resolve) => chromeSrv.close(resolve)));

  // Port B: VSCode-like endpoint (passes URL filter but WS probe returns isHost: false)
  let portBHits = 0;
  const vscodeSrv = http.createServer((req, res) => {
    portBHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      {
        id: 'non-host-local',
        type: 'page',
        title: 'VS Code',
        url: 'vscode-file://vscode-app/index.html',
        webSocketDebuggerUrl: `ws://127.0.0.1:${vscodePort}/devtools/page/non-host-local`
      }
    ]));
  });
  await new Promise((resolve) => vscodeSrv.listen(0, '127.0.0.1', resolve));
  const vscodePort = vscodeSrv.address().port;
  t.after(() => new Promise((resolve) => vscodeSrv.close(resolve)));
  vscodeSrv.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let acc = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      while (acc.length >= 2) {
        const frame = decodeClientWsFrame(acc);
        if (!frame) break;
        acc = acc.subarray(frame.totalLen);
        if (frame.opcode === 0x8) { socket.end(); return; }
        if (frame.opcode !== 0x1) continue;
        const msg = JSON.parse(frame.payload.toString('utf8'));
        const reply = JSON.stringify({ id: msg.id, result: { result: { type: 'object', value: { isHost: false, reason: 'no_electron_native' } } } });
        socket.write(encodeServerWsText(reply));
      }
    });
  });

  // Port C: Genuine Antigravity Mock CDP endpoint in Tier 3
  const hostCdp = await startMockCdpServerForEnv(env);
  t.after(() => hostCdp.stop());

  const activePortFile = path.join(dir, 'DevToolsActivePort');
  fs.writeFileSync(activePortFile, `${chromePort}\n/devtools/browser/fake\n`, 'utf8');
  const lastPortCachePath = path.join(pluginDir, 'cdp_last_port.json');
  fs.writeFileSync(lastPortCachePath, JSON.stringify({ port: vscodePort, updatedAtMs: Date.now() }), 'utf8');

  const injector = new CdpHudInjector({
    pluginDir,
    hudBridge: server.hudBridge,
    hudScriptPath: PRELOAD_HUD_PATH,
    getSidecarPort: () => server.port,
    getSidecarToken: () => server.token,
    devToolsActivePortPaths: [activePortFile],
    lastPortCachePath,
    asarPaths: [],
    processPortScanner: async () => [trapSidecarPort, server.port, hostCdp.port],
    shortcutDirs: [path.join(dir, 'empty-shortcuts')]
  });
  const st1 = await injector.tickOnce();
  assert.equal(st1.state, 'active', 'Must advance past Chrome/VSCode candidates into Tier 3 host CDP port');
  assert.equal(st1.port, hostCdp.port);
  assert.equal(st1.injectedTargets, 1);
  assert.ok(portAHits >= 1 && portBHits >= 1, 'Non-host candidates were probed without short-circuiting');
  const persistedAfterHost = JSON.parse(fs.readFileSync(lastPortCachePath, 'utf8'));
  assert.equal(persistedAfterHost.port, hostCdp.port, 'Only verified host CDP port should be persisted');

  // Verify configured sidecarPort is skipped before HTTP probe, and VSCode-only endpoint never persists
  sidecarJsonListHits = 0;
  fs.writeFileSync(activePortFile, `${trapSidecarPort}\n/devtools/browser/bad\n`, 'utf8');
  const onlyNonHostCache = path.join(dir, 'nonhost_last_port.json');
  const injectorOnlyNonHost = new CdpHudInjector({
    pluginDir,
    hudBridge: server.hudBridge,
    hudScriptPath: PRELOAD_HUD_PATH,
    getSidecarPort: () => trapSidecarPort,
    getSidecarToken: () => server.token,
    devToolsActivePortPaths: [activePortFile],
    lastPortCachePath: onlyNonHostCache,
    asarPaths: [],
    processPortScanner: async () => [trapSidecarPort, vscodePort],
    shortcutDirs: [path.join(dir, 'empty-shortcuts')]
  });
  const stOnlyNonHost = await injectorOnlyNonHost.tickOnce();
  assert.equal(sidecarJsonListHits, 0, 'Configured sidecarPort must be skipped before HTTP probe');
  assert.equal(stOnlyNonHost.state, 'port_missing_need_relaunch', 'Must not get stuck in waiting_for_window on VSCode-only endpoint');
  assert.equal(fs.existsSync(onlyNonHostCache), false, 'Must NEVER persist non-host port into cdp_last_port.json');
});

test('Suite 6b: B2 — lightweight slice ASAR patch detection reports yielded_to_asar when no CDP port is active', async (t) => {
  const dir = makeTempDir(t, 'suite6b');
  const { server, pluginDir } = createIsolatedServer(dir, { cdpInjector: false });
  await server.start();
  t.after(() => server.stop());

  const cleanAsar = path.join(dir, 'clean.app.asar');
  const patchedAsar = path.join(dir, 'patched.app.asar');
  fs.writeFileSync(cleanAsar, buildMinimalAsarBuffer({
    'dist/main.js': 'console.log("clean main");\n',
    'dist/preload.js': 'console.log("clean preload");\n'
  }));
  fs.writeFileSync(patchedAsar, buildMinimalAsarBuffer({
    'dist/main.js': `console.log("main");\n${HUD_BEGIN}\n// hud\n${HUD_END}\n`,
    'dist/preload.js': `console.log("preload");\n${HUD_BEGIN}\n// hud\n${HUD_END}\n`
  }));

  assert.equal(inspectAsarHudPatch(cleanAsar).patched, false);
  assert.equal(inspectAsarHudPatch(patchedAsar).patched, true);
  assert.equal(inspectAsarHudPatch(patchedAsar).reason, 'asar_hud');

  const injPatched = new CdpHudInjector({
    pluginDir,
    hudBridge: server.hudBridge,
    hudScriptPath: PRELOAD_HUD_PATH,
    getSidecarPort: () => server.port,
    getSidecarToken: () => server.token,
    devToolsActivePortPaths: [path.join(dir, 'missing-port')],
    lastPortCachePath: path.join(dir, 'missing-cache.json'),
    asarPaths: [patchedAsar],
    processPortScanner: async () => [],
    shortcutDirs: [path.join(dir, 'empty-shortcuts')]
  });
  const stPatched = await injPatched.tickOnce();
  assert.equal(stPatched.state, 'yielded_to_asar');
  assert.equal(stPatched.mode, 'asar');
  assert.equal(stPatched.port, null);

  const injClean = new CdpHudInjector({
    pluginDir,
    hudBridge: server.hudBridge,
    hudScriptPath: PRELOAD_HUD_PATH,
    getSidecarPort: () => server.port,
    getSidecarToken: () => server.token,
    devToolsActivePortPaths: [path.join(dir, 'missing-port')],
    lastPortCachePath: path.join(dir, 'missing-cache.json'),
    asarPaths: [cleanAsar],
    processPortScanner: async () => [],
    shortcutDirs: [path.join(dir, 'empty-shortcuts')]
  });
  const stClean = await injClean.tickOnce();
  assert.equal(stClean.state, 'port_missing_need_relaunch');
  assert.equal(stClean.mode, 'pending');
});

test('Suite 6c: B3 — disposeHud() prevents post-dispose AudioContext leak, modal resurrection, and turnEndTimer DOM re-mount', async (t) => {
  const env = createRealHudSandbox();
  t.after(() => env.cleanup());

  let createdAudioCtxCount = 0;
  let closedAudioCtxCount = 0;
  let bufferSourceCount = 0;
  let oscCreatedCount = 0;
  let pendingDecodeCallbacks = [];

  env.win.AudioContext = class MockAudioContext {
    constructor() {
      createdAudioCtxCount += 1;
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }
    resume() { return Promise.resolve(); }
    suspend() { this.state = 'suspended'; return Promise.resolve(); }
    close() { this.state = 'closed'; closedAudioCtxCount += 1; return Promise.resolve(); }
    createGain() { return { gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    createOscillator() { oscCreatedCount += 1; return { type: 'sine', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, start() {}, stop() {} }; }
    createBufferSource() { bufferSourceCount += 1; return { buffer: null, connect() {}, start() {} }; }
    decodeAudioData(_buf, okCb, errCb) {
      pendingDecodeCallbacks.push({ okCb, errCb });
    }
  };

  let overlayCallsAfterDispose = [];
  let disposed = false;
  env.win.electronNative = {
    wcvBrowser: {
      setPortalOverlayOpen: (val) => {
        if (disposed) overlayCallsAfterDispose.push(val);
        return Promise.resolve(true);
      }
    }
  };

  let recordTurnQuotaHits = 0;
  let resolveTurnEndState = null;
  let stateCallCount = 0;
  env.win.fetch = (url) => {
    const u = String(url || '');
    if (u.includes('/api/hud/boot')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          prefs: {
            soundEnabled: true,
            soundSet: 'boing',
            openSidecarShortcut: 'middle-click',
            turnCostBubble: true,
            volume: 0.8
          },
          frames: {},
          defaultFrames: {},
          builtinSkins: { purple: {}, heterochromia: {} },
          sounds: { boing_press: 'AQID', boing_release: 'BAUG' },
          customSounds: {}
        })
      });
    }
    if (u.includes('/api/hud/record-turn-quota')) {
      recordTurnQuotaHits += 1;
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    }
    if (u.includes('/api/hud/state')) {
      stateCallCount += 1;
      if (u.includes('turn-end')) {
        return new Promise((resolve) => {
          resolveTurnEndState = () => resolve({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              conv: { id: 'conv-1', rounds: 1, steps: 2, totalTokens: 500, contextTokens: 400, contextMaxTokens: 10000, contextPct: 4 },
              quota: { groups: [] }
            })
          });
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          conv: { id: 'conv-1', rounds: 1, steps: 1, totalTokens: 100, contextTokens: 100, contextMaxTokens: 10000, contextPct: 1 },
          quota: { groups: [] }
        })
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, conversations: [] }) });
  };

  // Add a visible extensions trigger so openSidecarObserverPanel enters async waitMs(...)
  const extBtn = env.doc.createElement('button');
  extBtn.setAttribute('data-testid', 'titlebar-more-actions');
  extBtn.getClientRects = () => [extBtn.getBoundingClientRect()];
  env.doc.body.appendChild(extBtn);

  // Add & later remove a stop button to trigger thinking -> idle turnEndTimer
  const stopBtn = env.doc.createElement('button');
  stopBtn.setAttribute('data-testid', 'stop-button');
  stopBtn.setAttribute('aria-label', 'Stop');
  stopBtn.getClientRects = () => [stopBtn.getBoundingClientRect()];
  env.doc.body.appendChild(stopBtn);

  const hudScript = fs.readFileSync(PRELOAD_HUD_PATH, 'utf8');
  env.win.__NEKO_CDP_BOOT__ = { mode: 'cdp', apiBase: 'http://127.0.0.1:19999', token: 'tok', sig: 'sig-b3' };
  vm.runInContext(hudScript, env.ctx, { filename: 'preload_hud.js' });
  await sleep(120);

  const petRoot = env.doc.getElementById('gemini-neko-pet-root');
  assert.ok(petRoot, 'HUD pet root must mount before dispose test');
  const avatarBtn = petRoot.querySelector('.gn-avatar-btn');
  assert.ok(avatarBtn, 'Pet avatar button must exist');

  // 1) Start thinking -> stop thinking so turnEndTimer fires after 360ms and blocks on turn-end fetch
  await sleep(320); // poll observes stopBtn (wasThinking = true)
  stopBtn.remove();
  await sleep(320); // poll observes idle -> schedules turnEndTimer (360ms)
  await sleep(420); // turnEndTimer fires -> awaits turn-end fetch

  // 2) Trigger playPressSound -> decodeAudioData stays pending
  avatarBtn.dispatchEvent({ type: 'pointerdown', button: 0, pointerType: 'mouse', pointerId: 1, clientX: 50, clientY: 50 });

  // 3) Trigger openSidecarObserverPanel via middle-click auxclick -> awaits waitMs(...)
  avatarBtn.dispatchEvent({ type: 'auxclick', button: 1 });

  const ctxCountBeforeDispose = createdAudioCtxCount;
  // Dispose HUD while decodeAudioData, openSidecarObserverPanel waitMs, and turnEndTimer fetch are all in-flight
  disposed = true;
  env.win.__GEMINI_NEKO_HUD_DISPOSE__();

  // Resolve in-flight decodeAudioData & turn-end fetch
  for (const cb of pendingDecodeCallbacks) {
    try { cb.okCb({ duration: 0.1 }); } catch {}
  }
  pendingDecodeCallbacks = [];
  if (typeof resolveTurnEndState === 'function') resolveTurnEndState();

  await sleep(450);

  assert.equal(createdAudioCtxCount, ctxCountBeforeDispose, 'Must NOT allocate a new AudioContext after disposeHud()');
  if (ctxCountBeforeDispose > 0) {
    assert.ok(closedAudioCtxCount >= 1, 'Existing AudioContext must be closed on disposeHud()');
  }
  assert.equal(bufferSourceCount, 0, 'Must NOT play decoded buffer after disposeHud()');
  assert.equal(oscCreatedCount, 0, 'Must NOT play oscillator fallback after disposeHud()');
  assert.equal(Boolean(env.doc.getElementById('gemini-neko-observer-modal')), false, 'Must NOT resurrect observer modal after disposeHud()');
  assert.equal(Boolean(env.doc.getElementById('gemini-neko-stats-bar')), false, 'Must NOT resurrect stats bar after disposeHud()');
  assert.equal(recordTurnQuotaHits, 0, 'Must NOT invoke record-turn-quota after disposeHud()');
  assert.equal(overlayCallsAfterDispose.includes(true), false, 'Must NOT re-lock native portal overlay to true after disposeHud()');
  assert.ok(stateCallCount >= 1);
});

// =========================================================================
// Suite 7: Bug B4 + B5 + B6 Regression Tests
// =========================================================================
test('Suite 7a: B4 — shortcut revert preserves custom flags & isolated --uninstall disposes live CDP HUD and deletes plugin dir', async (t) => {
  // 1. unpatchLinuxDesktopEntryContent preserves custom args and ignores non-zero user port
  const origDesktop = '[Desktop Entry]\nName=Antigravity\nExec=/opt/antigravity/antigravity --ozone-platform=wayland %U\n';
  const patched = patchLinuxDesktopEntryContent(origDesktop);
  assert.equal(patched.changed, true);
  assert.match(patched.content, /--remote-debugging-port=0 --remote-debugging-address=127\.0\.0\.1/);
  const reverted = unpatchLinuxDesktopEntryContent(patched.content);
  assert.equal(reverted.changed, true);
  assert.equal(reverted.content, origDesktop);

  const customPortDesktop = '[Desktop Entry]\nName=Antigravity\nExec=/opt/antigravity/antigravity --remote-debugging-port=9222 %U\n';
  const untouched = unpatchLinuxDesktopEntryContent(customPortDesktop);
  assert.equal(untouched.changed, false);
  assert.equal(untouched.content, customPortDesktop);

  // 2. CdpHudInjector patch -> revert round-trip on isolated Linux .desktop dir
  const dir = makeTempDir(t, 'suite7a');
  const userAppsDir = path.join(dir, 'apps');
  fs.mkdirSync(userAppsDir, { recursive: true });
  const desktopFile = path.join(userAppsDir, 'antigravity.desktop');
  fs.writeFileSync(desktopFile, origDesktop, 'utf8');
  const linuxInj = new CdpHudInjector({
    pluginDir: path.join(dir, 'linux-plugin'),
    platform: 'linux',
    linuxUserApplicationsDir: userAppsDir,
    linuxSystemApplicationsDirs: [],
    asarPaths: []
  });
  const patchRep = await linuxInj.ensureCdpLaunchShortcuts({ force: true });
  assert.equal(patchRep.patched, 1);
  const revertRep = await linuxInj.revertCdpLaunchShortcuts();
  assert.equal(revertRep.reverted, 1);
  assert.equal(fs.readFileSync(desktopFile, 'utf8'), origDesktop);

  // 3. Isolated setup.cjs --uninstall disposes live CDP-injected HUD and removes plugin dir without touching real host
  const fakeConfigDir = path.join(dir, 'gemini-config');
  const fakePluginDir = path.join(fakeConfigDir, 'plugins', 'gemini-neko-cockpit');
  fs.mkdirSync(path.join(fakePluginDir, 'sidecars', 'neko-cockpit'), { recursive: true });
  fs.writeFileSync(path.join(fakePluginDir, 'plugin.json'), '{"name":"gemini-neko-cockpit"}', 'utf8');
  fs.writeFileSync(path.join(fakePluginDir, 'sidecars', 'neko-cockpit', 'sidecar.json'), '{"id":"neko-cockpit"}', 'utf8');

  const fakeResourcesDir = path.join(dir, 'fake-resources');
  fs.mkdirSync(fakeResourcesDir, { recursive: true });
  const fakeAsarPath = path.join(fakeResourcesDir, 'app.asar');
  const origCleanAsarBuf = buildMinimalAsarBuffer({
    'dist/main.js': 'console.log("fake main");\n',
    'dist/preload.js': 'console.log("fake preload");\n'
  });
  fs.writeFileSync(fakeAsarPath, origCleanAsarBuf);
  fs.writeFileSync(path.join(fakeResourcesDir, 'app.asar.neko-staged'), 'stale-staged', 'utf8');

  const env = createRealHudSandbox();
  t.after(() => env.cleanup());
  const { server } = createIsolatedServer(dir, { cdpInjector: false });
  await server.start();
  t.after(() => server.stop());
  const mockCdp = await startMockCdpServerForEnv(env);
  t.after(() => mockCdp.stop());

  const activePortFile = path.join(dir, 'DevToolsActivePort');
  fs.writeFileSync(activePortFile, `${mockCdp.port}\n/devtools/browser/test\n`, 'utf8');
  const emptyShortcuts = path.join(dir, 'empty-shortcuts');
  fs.mkdirSync(emptyShortcuts, { recursive: true });

  // First inject HUD into mock window
  const inj = new CdpHudInjector({
    pluginDir: fakePluginDir,
    hudBridge: server.hudBridge,
    hudScriptPath: PRELOAD_HUD_PATH,
    getSidecarPort: () => server.port,
    getSidecarToken: () => server.token,
    devToolsActivePortPaths: [activePortFile],
    asarPaths: [],
    processPortScanner: async () => [],
    shortcutDirs: [emptyShortcuts]
  });
  const st = await inj.tickOnce();
  assert.equal(st.state, 'active');
  await sleep(120);
  assert.ok(env.doc.getElementById('gemini-neko-pet-root'), 'HUD must be mounted before --uninstall');

  // Run isolated setup.cjs --uninstall asynchronously so parent event loop can serve mockCdp HTTP/WS
  const childEnv = {
    ...process.env,
    ANTIGRAVITY_CONFIG_DIR: fakeConfigDir,
    ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE: activePortFile,
    ANTIGRAVITY_SHORTCUT_DIRS: emptyShortcuts
  };
  delete childEnv.ANTIGRAVITY_APP_DATA_DIR;
  const stdout = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [path.join(REPO_ROOT, 'setup.cjs'), '--uninstall', '--install-dir', fakeResourcesDir],
      {
        encoding: 'utf8',
        timeout: 15000,
        env: childEnv
      },
      (err, out, stderr) => {
        if (err) reject(new Error(`${err.message}\nstdout: ${out}\nstderr: ${stderr}`));
        else resolve(out);
      }
    );
  });
  assert.match(stdout, /Uninstalled cleanly/);
  assert.equal(fs.existsSync(fakePluginDir), false, 'Isolated plugin dir must be removed');
  assert.equal(Boolean(env.doc.getElementById('gemini-neko-pet-root')), false, 'Live CDP-injected HUD must be disposed by --uninstall');
  assert.equal(fs.existsSync(path.join(fakeResourcesDir, 'app.asar.neko.bak')), false, 'Unpatched app.asar must NOT create .neko.bak on --uninstall');
  assert.equal(fs.existsSync(path.join(fakeResourcesDir, 'app.asar.neko-staged')), false, 'Stale .neko-staged must be cleaned up on --uninstall');
  assert.equal(fs.readFileSync(fakeAsarPath).equals(origCleanAsarBuf), true, 'Unpatched official app.asar bytes must remain 100% untouched');
});

test('Suite 7b: B5 — pet size slider max matches backend normalization cap (200px)', async (t) => {
  const hudSrc = fs.readFileSync(PRELOAD_HUD_PATH, 'utf8');
  assert.match(hudSrc, /min="64"\s+max="200"\s+step="2"[^>]*data-gn-range="size"/);

  const dir = makeTempDir(t, 'suite7b');
  const bridge = new HudHostBridge({ pluginDir: path.join(dir, 'plugin'), syncBundledAssets: false });
  assert.equal(bridge.savePrefs({ size: 200 }).size, 200);
  assert.equal(bridge.savePrefs({ size: 220 }).size, 200);
  assert.equal(bridge.savePrefs({ size: 40 }).size, 64);
});

test('Suite 7c: B6 — discovered --user-data-dir feeds Tier 1 discovery & patCount writes are debounced', async (t) => {
  // 1. Linux --user-data-dir extraction feeds Tier 1 DevToolsActivePort discovery even when ss/lsof return empty
  const dir = makeTempDir(t, 'suite7c');
  const customProfileDir = path.join(dir, 'custom-profile');
  fs.mkdirSync(customProfileDir, { recursive: true });
  fs.writeFileSync(path.join(customProfileDir, 'DevToolsActivePort'), '43219\n/devtools/browser/abc\n', 'utf8');

  const inj = new CdpHudInjector({
    pluginDir: path.join(dir, 'plugin'),
    platform: 'linux',
    env: { HOME: path.join(dir, 'empty-home') },
    homeDir: path.join(dir, 'empty-home'),
    asarPaths: [],
    execFileFn: async (cmd) => {
      if (cmd === 'ps') {
        return `12345 /opt/antigravity/antigravity --user-data-dir="${customProfileDir}"\n`;
      }
      return '';
    }
  });
  const ports = await inj.discoverCdpPorts({ allowProcessScan: true });
  assert.ok(
    ports.some((p) => p.port === 43219 && p.source === 'devtools_active_port'),
    `Expected custom --user-data-dir DevToolsActivePort 43219, got ${JSON.stringify(ports)}`
  );

  // 2. patCount clicks debounce into a single POST /api/hud/prefs and cancel cleanly on disposeHud()
  const env = createRealHudSandbox();
  t.after(() => env.cleanup());
  const savedPatches = [];
  env.win.fetch = (url, opts) => {
    const u = String(url || '');
    if (u.includes('/api/hud/boot')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          prefs: { patCount: 0, soundEnabled: false, openSidecarShortcut: 'off' },
          frames: {},
          defaultFrames: {},
          builtinSkins: { purple: {}, heterochromia: {} },
          sounds: {},
          customSounds: {}
        })
      });
    }
    if (u.includes('/api/hud/prefs')) {
      const body = opts && opts.body ? JSON.parse(opts.body) : {};
      savedPatches.push(body);
      return Promise.resolve({ ok: true, status: 200, json: async () => body });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, conv: null, quota: { groups: [] } }) });
  };

  const hudSrc = fs.readFileSync(PRELOAD_HUD_PATH, 'utf8');
  env.win.__NEKO_CDP_BOOT__ = { mode: 'cdp', apiBase: 'http://127.0.0.1:19999', token: 'tok', sig: 'sig-b6' };
  vm.runInContext(hudSrc, env.ctx, { filename: 'preload_hud.js' });
  await sleep(100);

  const avatarBtn = env.doc.getElementById('gemini-neko-pet-root').querySelector('.gn-avatar-btn');
  const clickOnce = () => {
    avatarBtn.dispatchEvent({ type: 'pointerdown', button: 0, pointerType: 'mouse', pointerId: 1, clientX: 50, clientY: 50 });
    avatarBtn.dispatchEvent({ type: 'pointerup', button: 0, pointerType: 'mouse', pointerId: 1, clientX: 50, clientY: 50 });
  };

  clickOnce(); clickOnce(); clickOnce(); clickOnce();
  assert.equal(savedPatches.length, 0, 'Rapid pat clicks must be debounced, not persisted synchronously');

  await sleep(1180);
  assert.equal(savedPatches.length, 1, 'Four rapid clicks must coalesce into a single prefs save');
  assert.equal(savedPatches[0].patCount, 4, 'Coalesced save must carry final patCount=4');

  // Dispose before debounce timer fires -> must not send post-dispose prefs save
  clickOnce(); clickOnce();
  env.win.__GEMINI_NEKO_HUD_DISPOSE__();
  await sleep(1180);
  assert.equal(savedPatches.length, 1, 'Pending patCount save must be cancelled by disposeHud()');
});

test('Suite 7d: B7-1 & B7-2 — isolated config ignores host ANTIGRAVITY_APP_DATA_DIR & explicit --install-dir never falls back to host', async (t) => {
  const dir = makeTempDir(t, 'suite7d');
  const fakeConfigDir = path.join(dir, 'gemini-config');
  const fakePluginDir = path.join(fakeConfigDir, 'plugins', 'gemini-neko-cockpit');
  const emptyInstallDir = path.join(dir, 'empty-install');
  const missingPortFile = path.join(dir, 'missing-DevToolsActivePort');
  const emptyShortcuts = path.join(dir, 'empty-shortcuts');
  fs.mkdirSync(emptyInstallDir, { recursive: true });
  fs.mkdirSync(emptyShortcuts, { recursive: true });

  // 1. B7-2: --check with explicit empty --install-dir must NOT fall back to host app.asar
  const checkEnv = {
    ...process.env,
    ANTIGRAVITY_CONFIG_DIR: fakeConfigDir,
    ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE: missingPortFile,
    ANTIGRAVITY_SHORTCUT_DIRS: emptyShortcuts
  };
  delete checkEnv.ANTIGRAVITY_APP_DATA_DIR;
  const checkStdout = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [path.join(REPO_ROOT, 'setup.cjs'), '--check', '--install-dir', emptyInstallDir],
      { encoding: 'utf8', timeout: 15000, env: checkEnv },
      (err, out, stderr) => {
        if (out && out.trim().startsWith('{')) resolve(out);
        else reject(new Error(`${err ? err.message : 'missing JSON'}\nstdout: ${out}\nstderr: ${stderr}`));
      }
    );
  });
  const report = JSON.parse(checkStdout);
  assert.equal(report.asarStatus.resourcesDir, '', 'Explicit empty --install-dir must NOT fall back to host resourcesDir');
  assert.equal(report.asarStatus.asarExists, false, 'Explicit empty --install-dir must report asarExists=false');

  // 2. B7-1: --uninstall in custom config dir must NOT kill PID listed in ANTIGRAVITY_APP_DATA_DIR/server_info.json
  fs.mkdirSync(path.join(fakePluginDir, 'sidecars', 'neko-cockpit'), { recursive: true });
  fs.writeFileSync(path.join(fakePluginDir, 'plugin.json'), '{"name":"gemini-neko-cockpit"}', 'utf8');
  fs.writeFileSync(path.join(fakePluginDir, 'sidecars', 'neko-cockpit', 'sidecar.json'), '{"id":"neko-cockpit"}', 'utf8');

  const fakeAppDataDir = path.join(dir, 'fake-app-data');
  const serverInfoDir = path.join(fakeAppDataDir, 'sidecar_data', 'gemini-neko-cockpit', 'neko-cockpit', 'data');
  fs.mkdirSync(serverInfoDir, { recursive: true });

  const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    try { if (decoy.exitCode === null) decoy.kill('SIGKILL'); } catch {}
  });
  assert.ok(decoy.pid > 0, 'Decoy child process must start');
  fs.writeFileSync(path.join(serverInfoDir, 'server_info.json'), JSON.stringify({ pid: decoy.pid }), 'utf8');

  const uninstallEnv = {
    ...process.env,
    ANTIGRAVITY_CONFIG_DIR: fakeConfigDir,
    ANTIGRAVITY_APP_DATA_DIR: fakeAppDataDir,
    ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE: missingPortFile,
    ANTIGRAVITY_SHORTCUT_DIRS: emptyShortcuts
  };
  const uninstallStdout = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [path.join(REPO_ROOT, 'setup.cjs'), '--uninstall', '--install-dir', emptyInstallDir],
      { encoding: 'utf8', timeout: 15000, env: uninstallEnv },
      (err, out, stderr) => {
        if (err) reject(new Error(`${err.message}\nstdout: ${out}\nstderr: ${stderr}`));
        else resolve(out);
      }
    );
  });
  assert.match(uninstallStdout, /Uninstalled cleanly/);
  assert.equal(fs.existsSync(fakePluginDir), false, 'Isolated plugin dir must be removed');
  assert.equal(decoy.exitCode, null, 'Decoy process in ANTIGRAVITY_APP_DATA_DIR must NOT be killed under custom config dir');
  assert.doesNotThrow(() => process.kill(decoy.pid, 0), 'Decoy process must still be alive');
});

// =========================================================================
// Suite 8: Performance Optimizations P1–P4 Regression Tests
// =========================================================================
test('Suite 8a: P1 — busy/turn-end HUD polls use incremental single-conv refresh without blowing global caches', async (t) => {
  const dir = makeTempDir(t, 'suite8a');
  const convId = '11111111-2222-3333-4444-555555555555';
  const { server } = createIsolatedServer(dir, { cdpInjector: false });
  await server.start();
  t.after(() => server.stop());

  const logsDir = path.join(server.brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  const step1 = JSON.stringify({
    type: 'USER_INPUT',
    timestamp: new Date().toISOString(),
    step_index: 1,
    content: 'hello'
  });
  const step2 = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    timestamp: new Date().toISOString(),
    step_index: 2,
    content: 'hi there',
    usage: { input_tokens: 120, cache_read_tokens: 0, output_tokens: 30 }
  });
  fs.writeFileSync(transcriptPath, `${step1}\n${step2}\n`, 'utf8');

  server.trajectoriesInitialSyncDone = true;
  server.lsTrajectoriesFetchedAtMs = Date.now();
  server.syncTrajectoriesFromLanguageServer = async () => false;
  server.refreshQuotaSummary = async () => null;
  server.refreshUserPlanAsync = async () => null;
  server.refreshIndex({ force: true });

  let gitInvalidations = 0;
  const origInvalidate = server.gitCache.invalidateMtimeChecks.bind(server.gitCache);
  server.gitCache.invalidateMtimeChecks = () => {
    gitInvalidations += 1;
    return origInvalidate();
  };
  const projForceCalls = [];
  const origRefreshProj = server.refreshProjectsRegistry.bind(server);
  server.refreshProjectsRegistry = (forceFlag) => {
    projForceCalls.push(Boolean(forceFlag));
    return origRefreshProj(forceFlag);
  };

  const authHeaders = { 'X-Sidecar-Token': server.token };
  const rBusy1 = await fetch(`http://127.0.0.1:${server.port}/api/hud/state?convId=${convId}&strict=1&mode=busy`, { headers: authHeaders });
  assert.equal(rBusy1.status, 200);
  const busy1 = await rBusy1.json();
  assert.equal(busy1.ok, true);
  assert.equal(busy1.conv.id, convId);
  const initialSteps = busy1.conv.steps;
  const initialTokens = busy1.conv.totalTokens;

  const rSumBusy = await fetch(`http://127.0.0.1:${server.port}/api/hud-summary?convId=${convId}&strict=1&mode=busy`, { headers: authHeaders });
  assert.equal(rSumBusy.status, 200);
  assert.equal(gitInvalidations, 0, 'Busy polls must NOT invalidate gitCache');
  assert.equal(projForceCalls.includes(true), false, 'Busy polls must NOT force-refresh projectsRegistry');

  // Append a new step and ensure busy poll incrementally picks it up via refreshSingleEntry
  const step3 = JSON.stringify({
    type: 'USER_INPUT',
    timestamp: new Date(Date.now() + 1000).toISOString(),
    step_index: 3,
    content: 'follow up'
  });
  const step4 = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    timestamp: new Date(Date.now() + 2000).toISOString(),
    step_index: 4,
    content: 'updated reply',
    usage: { input_tokens: 200, cache_read_tokens: 50, output_tokens: 80 }
  });
  fs.appendFileSync(transcriptPath, `${step3}\n${step4}\n`, 'utf8');
  const futureDate = new Date(Date.now() + 2000);
  fs.utimesSync(transcriptPath, futureDate, futureDate);

  const rBusy2 = await fetch(`http://127.0.0.1:${server.port}/api/hud/state?convId=${convId}&strict=1&mode=busy`, { headers: authHeaders });
  assert.equal(rBusy2.status, 200);
  const busy2 = await rBusy2.json();
  assert.ok(busy2.conv.steps > initialSteps || busy2.conv.totalTokens > initialTokens, 'Busy poll must incrementally reflect newly appended transcript step');
  assert.equal(gitInvalidations, 0, 'Incremental busy refresh must still keep gitCache intact');
  assert.equal(projForceCalls.includes(true), false, 'Incremental busy refresh must still keep projectsRegistry cache intact');

  // Explicit force=1&refresh=1 must still trigger global cache invalidation
  const rForce = await fetch(`http://127.0.0.1:${server.port}/api/hud/state?convId=${convId}&strict=1&force=1&refresh=1`, { headers: authHeaders });
  assert.equal(rForce.status, 200);
  assert.equal(gitInvalidations, 1, 'Explicit force refresh must still invalidate gitCache');
  assert.equal(projForceCalls.includes(true), true, 'Explicit force refresh must still force-refresh projectsRegistry');

  // Verify preload_hud.js sends mode=busy (and NOT force=1) during busy poll
  const env = createRealHudSandbox();
  t.after(() => env.cleanup());
  const requestedUrls = [];
  env.win.fetch = (url) => {
    const u = String(url || '');
    requestedUrls.push(u);
    if (u.includes('/api/hud/boot')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          prefs: { soundEnabled: false, openSidecarShortcut: 'off' },
          frames: {},
          defaultFrames: {},
          builtinSkins: { purple: {}, heterochromia: {} },
          sounds: {},
          customSounds: {}
        })
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, conv: null, quota: { groups: [] } }) });
  };
  const stopBtn = env.doc.createElement('button');
  stopBtn.setAttribute('data-tooltip-id', 'input-send-button-cancel-tooltip');
  stopBtn.getClientRects = () => [stopBtn.getBoundingClientRect()];
  env.doc.body.appendChild(stopBtn);

  env.win.__NEKO_CDP_BOOT__ = { mode: 'cdp', apiBase: 'http://127.0.0.1:19999', token: 'tok', sig: 'sig-p1' };
  vm.runInContext(fs.readFileSync(PRELOAD_HUD_PATH, 'utf8'), env.ctx, { filename: 'preload_hud.js' });
  await sleep(1700);
  env.win.__GEMINI_NEKO_HUD_DISPOSE__();

  const busyStateUrls = requestedUrls.filter((u) => u.includes('/api/hud/state') && u.includes('mode=busy'));
  assert.ok(busyStateUrls.length >= 1, `Expected preload_hud.js to emit mode=busy poll, got ${JSON.stringify(requestedUrls)}`);
  for (const u of busyStateUrls) {
    assert.equal(u.includes('force=1'), false, `Busy poll URL must NOT contain force=1: ${u}`);
  }
});

test('Suite 8b: P2 — reverse short-circuit visibility scan, single-pass sideInfo reuse, and 150ms MutationObserver throttle', async (t) => {
  const hudSrc = fs.readFileSync(PRELOAD_HUD_PATH, 'utf8');
  // Static contract check for single-pass sideInfo reuse
  assert.match(hudSrc, /function applyPetPositionFromAnchor\(sideInfoArg\)/);
  assert.match(hudSrc, /setPetLeftTop\(pos\.left,\s*pos\.top,\s*\{\s*sideInfo\s*\}\)/);
  assert.match(hudSrc, /applyPetPositionFromAnchor\(side\)/);

  const env = createRealHudSandbox();
  t.after(() => env.cleanup());

  let obsCallback = null;
  env.ctx.MutationObserver = class MockMutationObserver {
    constructor(cb) { obsCallback = cb; }
    observe() {}
    disconnect() { obsCallback = null; }
  };

  let stateCalls = 0;
  env.win.fetch = (url) => {
    const u = String(url || '');
    if (u.includes('/api/hud/boot')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          prefs: { soundEnabled: false, openSidecarShortcut: 'off', avoidSidePane: true },
          frames: {},
          defaultFrames: {},
          builtinSkins: { purple: {}, heterochromia: {} },
          sounds: {},
          customSounds: {}
        })
      });
    }
    if (u.includes('/api/hud/state')) {
      stateCalls += 1;
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, conv: null, quota: { groups: [] } }) });
  };

  // Mount a conversation-view with 60 message nodes; track how many getClientRects calls happen
  const view = env.doc.createElement('div');
  view.setAttribute('data-testid', 'conversation-view');
  view.setAttribute('data-cascade-id', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  view.getClientRects = () => [view.getBoundingClientRect()];

  let rectChecks = 0;
  for (let i = 0; i < 60; i += 1) {
    const msg = env.doc.createElement('div');
    msg.setAttribute('data-testid', 'planner-response-text');
    msg.getClientRects = () => {
      rectChecks += 1;
      return [{ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }];
    };
    view.appendChild(msg);
  }
  env.doc.body.appendChild(view);

  // Measure side-pane scan calls during MutationObserver burst via querySelectorAll counter
  let sidePaneSelectorCalls = 0;
  const origQsa = env.doc.querySelectorAll.bind(env.doc);
  env.doc.querySelectorAll = (sel) => {
    if (typeof sel === 'string' && sel.includes('[data-browser-hole]')) {
      sidePaneSelectorCalls += 1;
    }
    return origQsa(sel);
  };

  env.win.__NEKO_CDP_BOOT__ = { mode: 'cdp', apiBase: 'http://127.0.0.1:19999', token: 'tok', sig: 'sig-p2' };
  vm.runInContext(hudSrc, env.ctx, { filename: 'preload_hud.js' });
  await sleep(100);

  assert.ok(obsCallback, 'MutationObserver must be registered');
  rectChecks = 0;
  sidePaneSelectorCalls = 0;

  // Fire 20 rapid mutations within ~20ms -> throttle must coalesce to <= 2 runs (leading + trailing)
  for (let i = 0; i < 20; i += 1) {
    obsCallback([]);
  }
  await sleep(220);

  // Note: pollTimer ticks once at 250ms, not yet fired at 220ms (or at most once around boot+320ms).
  // Reverse short-circuit should check only ~1 visible message node per detectActiveConvId call (far below 60).
  assert.ok(rectChecks < 15, `Expected reverse short-circuit (<15 rect checks for 60 nodes), got ${rectChecks}`);
  assert.ok(sidePaneSelectorCalls <= 4, `Expected throttled MutationObserver (<=4 side-pane scans for 20 bursts), got ${sidePaneSelectorCalls}`);

  // R2-P0-1 regression: window resize + toggle-avoid-side-pane / toggle-avoid-scrollbar must not throw ReferenceError
  const petRoot = env.doc.getElementById('gemini-neko-pet-root');
  assert.ok(petRoot, 'HUD pet root must be mounted');
  petRoot.querySelector('.gn-avatar-btn').dispatchEvent({ type: 'contextmenu' });
  const openSetBtn = petRoot.querySelector('[data-gn-pet="open-settings"]');
  assert.ok(openSetBtn, 'Settings button must render in card panel');
  petRoot.dispatchEvent({ type: 'click', target: openSetBtn });

  const sideChipBefore = petRoot.querySelector('[data-gn-pet="toggle-avoid-side-pane"]');
  assert.ok(sideChipBefore && sideChipBefore.classList.contains('is-active'), 'avoidSidePane defaults to active');
  petRoot.dispatchEvent({ type: 'click', target: sideChipBefore });
  const sideChipAfter = petRoot.querySelector('[data-gn-pet="toggle-avoid-side-pane"]');
  assert.equal(sideChipAfter.classList.contains('is-active'), false, 'toggle-avoid-side-pane must re-render settings chip without ReferenceError');

  const scrollChipBefore = petRoot.querySelector('[data-gn-pet="toggle-avoid-scrollbar"]');
  assert.ok(scrollChipBefore && !scrollChipBefore.classList.contains('is-active'), 'avoidScrollbar defaults to inactive');
  petRoot.dispatchEvent({ type: 'click', target: scrollChipBefore });
  const scrollChipAfter = petRoot.querySelector('[data-gn-pet="toggle-avoid-scrollbar"]');
  assert.equal(scrollChipAfter.classList.contains('is-active'), true, 'toggle-avoid-scrollbar must re-render settings chip without ReferenceError');

  env.win.dispatchEvent({ type: 'resize' });
  await sleep(140);
  assert.equal(env.uncaughtErrors.length, 0, `Unexpected timer/rAF errors: ${env.uncaughtErrors.map((e) => e && e.message).join('; ')}`);

  // Verify disposeHud cancels any trailing throttle timer cleanly
  obsCallback([]);
  const scansBeforeDispose = sidePaneSelectorCalls;
  env.win.__GEMINI_NEKO_HUD_DISPOSE__();
  await sleep(220);
  assert.equal(sidePaneSelectorCalls, scansBeforeDispose, 'No trailing MutationObserver scan may fire after disposeHud()');
  assert.ok(stateCalls >= 0);
});

test('Suite 8c: P3 — CdpHudInjector adapts poll interval between active/yielded steady state and pending state', async (t) => {
  const dir = makeTempDir(t, 'suite8c');
  let endpointReady = false;
  let tickCount = 0;

  const inj = new CdpHudInjector({
    pluginDir: path.join(dir, 'plugin'),
    pollIntervalMs: 60,
    steadyPollIntervalMs: 320,
    asarPaths: [],
    devToolsActivePortPaths: [path.join(dir, 'missing-port')],
    lastPortCachePath: path.join(dir, 'missing-cache.json'),
    shortcutDirs: [path.join(dir, 'empty-shortcuts')],
    processPortScanner: async () => (endpointReady ? [45678] : []),
    getSidecarPort: () => 50000,
    getSidecarToken: () => 'tok',
    hudScriptLoader: () => '/* mock hud */',
    cdpHttpGetJsonFn: async () => {
      if (!endpointReady) throw new Error('ECONNREFUSED');
      return [{ id: 't1', type: 'page', title: 'Antigravity', url: 'file:///app/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:45678/devtools/page/t1' }];
    },
    cdpEvaluateFn: async (_wsUrl, expr) => {
      const s = String(expr || '');
      if (s.includes('__NEKO_CDP_BOOT__')) return { injected: true, mode: 'cdp' };
      return { isHost: true, hasBody: true, domMode: '', hasPetDom: false, hasStyleDom: false, activeSig: '' };
    }
  });
  t.after(() => inj.stop());

  const origTickOnce = inj.tickOnce.bind(inj);
  inj.tickOnce = async () => {
    tickCount += 1;
    return origTickOnce();
  };

  // 1. Pending state keeps fast pollIntervalMs (60ms)
  inj.start();
  await sleep(165);
  assert.equal(inj.getStatus().state, 'port_missing_need_relaunch');
  assert.equal(inj.currentPollIntervalMs, 60, 'Pending state must use fast pollIntervalMs');
  assert.ok(tickCount >= 2, `Expected fast polling ticks while pending, got ${tickCount}`);

  // 2. Switching to active host window backs off to steadyPollIntervalMs (320ms)
  endpointReady = true;
  inj.lastProcessScanAtMs = 0; // bypass 15s process scan cooldown
  await inj.syncWithPrefs({ cdpInjectionEnabled: true, cdpAutoPatchShortcuts: false });
  assert.equal(inj.getStatus().state, 'active');
  assert.equal(inj.getStatus().injectedTargets, 1);
  assert.equal(inj.currentPollIntervalMs, 320, 'Active steady state must back off to steadyPollIntervalMs');

  const ticksAfterActive = tickCount;
  await sleep(240);
  assert.equal(tickCount, ticksAfterActive, 'Steady-state backoff must NOT fire before 320ms elapses');

  // 3. stop() cancels pollTimer cleanly
  await inj.stop();
  assert.equal(inj.pollTimer, null, 'stop() must clear pollTimer');
  const ticksAtStop = tickCount;
  await sleep(160);
  assert.equal(tickCount, ticksAtStop, 'No ticks may fire after stop()');
});

test('Suite 8d: P4 — mtimeMs:size caching for loadBootAssets() and GET /ui.html with automatic invalidation on disk change', async (t) => {
  const dir = makeTempDir(t, 'suite8d');
  const pluginDir = path.join(dir, 'plugin');
  const assetsDir = path.join(dir, 'assets');
  fs.mkdirSync(path.join(assetsDir, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(assetsDir, 'skins', 'heterochromia'), { recursive: true });
  fs.mkdirSync(path.join(assetsDir, 'sounds'), { recursive: true });

  const idleFramePath = path.join(assetsDir, 'frames', 'idle.webp');
  const initialBytes = Buffer.from('RIFF_IDLE_V1');
  fs.writeFileSync(idleFramePath, initialBytes);
  fs.writeFileSync(path.join(assetsDir, 'sounds', 'boing_press.wav'), Buffer.from('RIFF_WAV_V1'));

  const bridge = new HudHostBridge({
    pluginDir,
    bundledAssetsDir: assetsDir,
    isolatedAssets: true,
    syncBundledAssets: false
  });
  const prefs = bridge.loadPrefs();

  const stats0 = getBase64AssetCacheStats();
  const boot1 = bridge.loadBootAssets(prefs);
  const stats1 = getBase64AssetCacheStats();
  assert.ok(boot1.frames.idle && boot1.frames.idle.includes(initialBytes.toString('base64')));
  assert.ok(stats1.misses > stats0.misses, 'First loadBootAssets must populate cache (misses > 0)');

  const boot2 = bridge.loadBootAssets(prefs);
  const stats2 = getBase64AssetCacheStats();
  assert.equal(boot2.frames.idle, boot1.frames.idle);
  assert.equal(stats2.misses, stats1.misses, 'Second loadBootAssets must have 0 new misses');
  assert.ok(stats2.hits >= stats1.hits + 2, 'Second loadBootAssets must hit cache for frames and sounds');

  // Modify one asset on disk -> only that file invalidates and returns updated content
  const updatedBytes = Buffer.from('RIFF_IDLE_V2_UPDATED');
  fs.writeFileSync(idleFramePath, updatedBytes);
  const nextMtime = new Date(Date.now() + 2000);
  fs.utimesSync(idleFramePath, nextMtime, nextMtime);

  const boot3 = bridge.loadBootAssets(prefs);
  const stats3 = getBase64AssetCacheStats();
  assert.ok(boot3.frames.idle.includes(updatedBytes.toString('base64')), 'Updated asset must invalidate cache entry');
  assert.equal(stats3.misses, stats2.misses + 1, 'Only the modified asset should incur a cache miss');

  // Test GET /ui.html caching and disk-change invalidation
  const tempUiPath = path.join(dir, 'ui.html');
  fs.writeFileSync(tempUiPath, '<!doctype html><html><head></head><body>V1</body></html>', 'utf8');
  const { server } = createIsolatedServer(dir, { cdpInjector: false });
  server.uiHtmlPath = tempUiPath;
  server._uiHtmlCache = { path: '', mtimeMs: -1, size: -1, content: '', hits: 0, misses: 0 };
  await server.start();
  t.after(() => server.stop());

  const r1 = await fetch(`http://127.0.0.1:${server.port}/ui.html`);
  assert.equal(r1.status, 200);
  const h1 = await r1.text();
  assert.match(h1, /V1/);
  assert.equal(server._uiHtmlCache.misses, 1);
  assert.equal(server._uiHtmlCache.hits, 0);

  const r2 = await fetch(`http://127.0.0.1:${server.port}/ui.html`);
  assert.equal(r2.status, 200);
  const h2 = await r2.text();
  assert.match(h2, /V1/);
  assert.equal(server._uiHtmlCache.misses, 1, 'Second GET /ui.html must hit cache');
  assert.equal(server._uiHtmlCache.hits, 1);

  fs.writeFileSync(tempUiPath, '<!doctype html><html><head></head><body>V2_REFRESHED</body></html>', 'utf8');
  fs.utimesSync(tempUiPath, nextMtime, nextMtime);

  const r3 = await fetch(`http://127.0.0.1:${server.port}/ui.html`);
  assert.equal(r3.status, 200);
  const h3 = await r3.text();
  assert.match(h3, /V2_REFRESHED/, 'Modified ui.html must invalidate cache and serve fresh HTML');
  assert.equal(server._uiHtmlCache.misses, 2);
});
