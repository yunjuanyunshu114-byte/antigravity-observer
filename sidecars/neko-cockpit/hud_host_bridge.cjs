'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FRAME_KEYS = ['idle', 'eat', 'grin', 'xd', 'wait'];
const CUSTOM_SOUND_SLOTS = ['press', 'release', 'complete', 'review'];
const BUILTIN_SKINS = ['purple', 'heterochromia'];

const SOUND_FILES = [
  'boing_press',
  'boing_release',
  'nya_press',
  'nya_release',
  'duck_press',
  'duck_release',
  'combo_chime',
  'review_alert'
];

const AUDIO_MIME_MAP = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm'
};

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif'
};

const DEFAULT_ANCHOR = {
  v: 2,
  hAnchor: 'right',
  hDist: 0,
  vAnchor: 'bottom',
  vDist: 0
};

const DEFAULT_PREFS = {
  prefsVersion: 2,
  enabled: true,
  showStatsBar: true,
  statsBarFontSize: 10.5,
  size: 112,
  bubbleScale: 1,
  bubbleFontScale: 1,
  bubbleAutoHideSec: 8,
  turnCostAutoHideSec: 10,
  bubbleStyle: 'text',
  openSidecarShortcut: 'off',
  pinObserverToolbar: false,
  opacity: 1,
  soundEnabled: true,
  soundSet: 'boing',
  volume: 0.78,
  customAudioPath: '',
  customSounds: {
    press: '',
    release: '',
    complete: '',
    review: ''
  },
  customSoundNames: {
    press: '',
    release: '',
    complete: '',
    review: ''
  },
  avoidSidePane: true,
  avoidScrollbar: false,
  scrollbarMargin: 16,
  completionEasterEgg: true,
  completionSound: false,
  turnCostBubble: true,
  reviewAlertEnabled: true,
  reviewAlertSound: true,
  cdpInjectionEnabled: true,
  cdpAutoPatchShortcuts: true,
  skin: 'purple',
  anchor: { ...DEFAULT_ANCHOR },
  patCount: 0,
  customDialogues: [],
  customFrames: {
    idle: '',
    eat: '',
    grin: '',
    xd: '',
    wait: ''
  }
};

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeFileAtomicSync(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  try {
    if (Buffer.isBuffer(data)) {
      fs.writeFileSync(tmp, data);
    } else {
      fs.writeFileSync(tmp, String(data), 'utf8');
    }
    try {
      fs.renameSync(tmp, targetPath);
    } catch {
      fs.copyFileSync(tmp, targetPath);
      fs.rmSync(tmp, { force: true });
    }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function isPathInsideDir(filePath, dirPath) {
  if (!filePath || !dirPath) return false;
  const resolvedFile = path.resolve(filePath);
  const resolvedDir = path.resolve(dirPath);
  const normFile = process.platform === 'win32' ? resolvedFile.toLowerCase() : resolvedFile;
  const normDir = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
  const prefix = normDir.endsWith(path.sep) ? normDir : normDir + path.sep;
  return normFile.startsWith(prefix);
}

const MAX_ASSET_CACHE_ENTRIES = 128;
const BASE64_ASSET_CACHE = new Map();
const BASE64_ASSET_CACHE_STATS = { hits: 0, misses: 0 };

function getBase64AssetCacheStats() {
  return {
    hits: BASE64_ASSET_CACHE_STATS.hits,
    misses: BASE64_ASSET_CACHE_STATS.misses,
    entries: BASE64_ASSET_CACHE.size
  };
}

function getAssetCacheKey(absPath) {
  const resolved = path.resolve(absPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readBase64AssetEntry(absPath, maxBytes = 8 * 1024 * 1024) {
  try {
    if (!absPath) return null;
    const key = getAssetCacheKey(absPath);
    if (!fs.existsSync(absPath)) {
      BASE64_ASSET_CACHE.delete(key);
      return null;
    }
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      BASE64_ASSET_CACHE.delete(key);
      return null;
    }
    const cached = BASE64_ASSET_CACHE.get(key);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      BASE64_ASSET_CACHE_STATS.hits += 1;
      return cached;
    }
    const b64 = fs.readFileSync(absPath).toString('base64');
    const entry = { mtimeMs: st.mtimeMs, size: st.size, b64, dataUrls: {} };
    if (!BASE64_ASSET_CACHE.has(key) && BASE64_ASSET_CACHE.size >= MAX_ASSET_CACHE_ENTRIES) {
      const oldestKey = BASE64_ASSET_CACHE.keys().next().value;
      if (oldestKey !== undefined) BASE64_ASSET_CACHE.delete(oldestKey);
    }
    BASE64_ASSET_CACHE.set(key, entry);
    BASE64_ASSET_CACHE_STATS.misses += 1;
    return entry;
  } catch {
    return null;
  }
}

function readBase64Asset(absPath, maxBytes = 8 * 1024 * 1024) {
  const entry = readBase64AssetEntry(absPath, maxBytes);
  return entry ? entry.b64 : '';
}

function readImageDataUrl(absPath, maxBytes = 6 * 1024 * 1024) {
  if (!absPath) return '';
  const ext = path.extname(absPath).toLowerCase();
  const mime = IMAGE_MIME_MAP[ext];
  if (!mime) return '';
  const entry = readBase64AssetEntry(absPath, maxBytes);
  if (!entry || !entry.b64) return '';
  if (!entry.dataUrls[mime]) {
    entry.dataUrls[mime] = `data:${mime};base64,${entry.b64}`;
  }
  return entry.dataUrls[mime];
}

function decodeBase64Payload(rawInput) {
  if (typeof rawInput !== 'string') return null;
  let clean = rawInput.trim();
  if (!clean) return null;
  const dataUrlMatch = clean.match(/^data:[^;,]+;base64,(.*)$/is);
  if (dataUrlMatch) {
    clean = dataUrlMatch[1];
  }
  clean = clean.replace(/\s+/g, '');
  if (!clean) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  if (clean.length % 4 === 1) return null;
  if (clean.length % 4 !== 0) {
    clean += '='.repeat(4 - (clean.length % 4));
  }
  try {
    const buf = Buffer.from(clean, 'base64');
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

function normalizeAnchor(raw, prefsVersion) {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_ANCHOR };
  const hAnchor = raw.hAnchor === 'left' ? 'left' : 'right';
  const vAnchor = raw.vAnchor === 'top' ? 'top' : 'bottom';
  let hDist = Number.isFinite(Number(raw.hDist))
    ? Math.max(0, Math.min(4000, Math.round(Number(raw.hDist))))
    : DEFAULT_ANCHOR.hDist;
  let vDist = Number.isFinite(Number(raw.vDist))
    ? Math.max(0, Math.min(4000, Math.round(Number(raw.vDist))))
    : DEFAULT_ANCHOR.vDist;
  if ((!prefsVersion || Number(prefsVersion) < 2) && hAnchor === 'right' && vAnchor === 'bottom' && hDist <= 24 && vDist <= 32) {
    hDist = 0;
    vDist = 0;
  }
  return { v: 2, hAnchor, hDist, vAnchor, vDist };
}

function normalizeCustomDialogues(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const txt = String(item ?? '').trim().slice(0, 120);
    if (!txt || seen.has(txt)) continue;
    seen.add(txt);
    out.push(txt);
    if (out.length >= 60) break;
  }
  return out;
}

function normalizeCustomFrames(raw) {
  const out = { idle: '', eat: '', grin: '', xd: '', wait: '' };
  if (!raw || typeof raw !== 'object') return out;
  for (const k of FRAME_KEYS) {
    out[k] = typeof raw[k] === 'string' ? raw[k].trim() : '';
  }
  return out;
}

function normalizeCustomSounds(raw, legacyPath) {
  const out = { press: '', release: '', complete: '', review: '' };
  if (raw && typeof raw === 'object') {
    for (const k of CUSTOM_SOUND_SLOTS) {
      out[k] = typeof raw[k] === 'string' ? raw[k].trim() : '';
    }
  }
  if (!out.release && typeof legacyPath === 'string' && legacyPath.trim()) {
    out.release = legacyPath.trim();
  }
  return out;
}

function normalizeCustomSoundNames(raw, sounds) {
  const out = { press: '', release: '', complete: '', review: '' };
  for (const k of CUSTOM_SOUND_SLOTS) {
    if (!sounds || !sounds[k]) {
      out[k] = '';
      continue;
    }
    const nm = raw && typeof raw === 'object' && typeof raw[k] === 'string'
      ? raw[k].trim().slice(0, 120)
      : '';
    out[k] = nm;
  }
  return out;
}

function normalizePrefs(raw) {
  const rawVer = raw && typeof raw === 'object' ? raw.prefsVersion : 2;
  const merged = { ...DEFAULT_PREFS, ...(raw && typeof raw === 'object' ? raw : {}) };
  merged.prefsVersion = 2;
  merged.enabled = merged.enabled !== false;
  merged.showStatsBar = merged.showStatsBar !== false;
  const sfs = Number(merged.statsBarFontSize);
  merged.statsBarFontSize = Number.isFinite(sfs)
    ? Math.max(9, Math.min(16, Math.round(sfs * 2) / 2))
    : DEFAULT_PREFS.statsBarFontSize;
  const sz = Number(merged.size);
  merged.size = Number.isFinite(sz) ? Math.max(64, Math.min(200, Math.round(sz))) : DEFAULT_PREFS.size;
  const bs = Number(merged.bubbleScale);
  merged.bubbleScale = Number.isFinite(bs) ? Math.max(0.65, Math.min(1.6, Math.round(bs * 100) / 100)) : 1;
  const bfs = Number(merged.bubbleFontScale);
  merged.bubbleFontScale = Number.isFinite(bfs)
    ? Math.max(0.75, Math.min(1.6, Math.round(bfs * 100) / 100))
    : DEFAULT_PREFS.bubbleFontScale;
  const bAuto = Number(merged.bubbleAutoHideSec);
  merged.bubbleAutoHideSec = Number.isFinite(bAuto)
    ? (bAuto <= 0 ? 0 : Math.max(1, Math.min(60, Math.round(bAuto))))
    : DEFAULT_PREFS.bubbleAutoHideSec;
  const tAuto = Number(merged.turnCostAutoHideSec);
  merged.turnCostAutoHideSec = Number.isFinite(tAuto)
    ? (tAuto <= 0 ? 0 : Math.max(1, Math.min(60, Math.round(tAuto))))
    : DEFAULT_PREFS.turnCostAutoHideSec;
  merged.bubbleStyle = merged.bubbleStyle === 'bars' ? 'bars' : 'text';
  merged.openSidecarShortcut = ['middle-click', 'both'].includes(merged.openSidecarShortcut)
    ? 'middle-click'
    : 'off';
  merged.pinObserverToolbar = Boolean(merged.pinObserverToolbar);
  const op = Number(merged.opacity);
  merged.opacity = Number.isFinite(op) ? Math.max(0.35, Math.min(1, Math.round(op * 100) / 100)) : 1;
  merged.soundEnabled = merged.soundEnabled !== false;
  merged.soundSet = ['boing', 'nya', 'duck', 'custom'].includes(merged.soundSet) ? merged.soundSet : 'boing';
  const vol = Number(merged.volume);
  merged.volume = Number.isFinite(vol) ? Math.max(0, Math.min(1, Math.round(vol * 100) / 100)) : DEFAULT_PREFS.volume;
  merged.customAudioPath = typeof merged.customAudioPath === 'string' ? merged.customAudioPath.trim() : '';
  merged.customSounds = normalizeCustomSounds(merged.customSounds, merged.customAudioPath);
  merged.customSoundNames = normalizeCustomSoundNames(merged.customSoundNames, merged.customSounds);
  merged.customAudioPath = merged.customSounds.release || '';
  merged.avoidSidePane = merged.avoidSidePane !== false;
  merged.avoidScrollbar = Boolean(merged.avoidScrollbar);
  const sm = Number(merged.scrollbarMargin);
  merged.scrollbarMargin = Number.isFinite(sm)
    ? Math.max(6, Math.min(48, Math.round(sm)))
    : DEFAULT_PREFS.scrollbarMargin;
  merged.completionEasterEgg = merged.completionEasterEgg !== false;
  merged.completionSound = Boolean(merged.completionSound);
  merged.turnCostBubble = merged.turnCostBubble !== false;
  merged.reviewAlertEnabled = merged.reviewAlertEnabled !== false;
  merged.reviewAlertSound = merged.reviewAlertSound !== false;
  merged.cdpInjectionEnabled = merged.cdpInjectionEnabled !== false;
  merged.cdpAutoPatchShortcuts = merged.cdpAutoPatchShortcuts !== false;
  merged.skin = BUILTIN_SKINS.includes(merged.skin) ? merged.skin : 'purple';
  merged.anchor = normalizeAnchor(merged.anchor, rawVer);
  const pats = Number(merged.patCount);
  merged.patCount = Number.isFinite(pats) && pats >= 0 ? Math.floor(pats) : 0;
  merged.customDialogues = normalizeCustomDialogues(merged.customDialogues);
  merged.customFrames = normalizeCustomFrames(merged.customFrames);
  return merged;
}

class HudHostBridge {
  constructor(options = {}) {
    this.pluginDir = options.pluginDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'gemini-neko-cockpit');
    this.prefsPath = options.prefsPath || path.join(this.pluginDir, 'hud_prefs.json');
    this.sidecarManifestPath = options.sidecarManifestPath || path.join(this.pluginDir, 'sidecars', 'neko-cockpit', 'sidecar.json');
    this.promptQuotaLogPath = options.promptQuotaLogPath || path.join(this.pluginDir, 'prompt_quota_log.json');
    this.customAssetsDir = options.customAssetsDir || path.join(this.pluginDir, 'assets', 'custom');
    this.customSoundsDir = options.customSoundsDir || path.join(this.pluginDir, 'assets', 'custom_sounds');
    this.bundledAssetsDir = options.bundledAssetsDir || path.resolve(__dirname, '..', '..', 'assets');
    this.isolatedAssets = Boolean(options.isolatedAssets);
    this.syncBundledAssets = options.syncBundledAssets !== false;
    this.lastAssetsSyncAt = 0;
  }

  loadPrefs() {
    const saved = readJsonSafe(this.prefsPath);
    const normalized = normalizePrefs(saved);
    if (saved && (!saved.prefsVersion || Number(saved.prefsVersion) < 2)) {
      try {
        writeFileAtomicSync(this.prefsPath, JSON.stringify(normalized, null, 2));
      } catch {}
    }
    return normalized;
  }

  syncSidecarToolbarPin(enabled) {
    try {
      if (!fs.existsSync(this.sidecarManifestPath)) return false;
      const raw = fs.readFileSync(this.sidecarManifestPath, 'utf8');
      const manifest = JSON.parse(raw);
      if (!manifest || !manifest.ui_config || !Array.isArray(manifest.ui_config.views) || !manifest.ui_config.views[0]) {
        return false;
      }
      const view = manifest.ui_config.views[0];
      const prevPinned = Boolean(view.show_in_toolbar);
      const nextPinned = Boolean(enabled);
      if (prevPinned === nextPinned) return false;
      if (nextPinned) {
        view.show_in_toolbar = true;
      } else {
        delete view.show_in_toolbar;
      }
      writeFileAtomicSync(this.sidecarManifestPath, JSON.stringify(manifest, null, 2) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  savePrefs(patch) {
    const current = this.loadPrefs();
    const nextRaw = { ...current, ...(patch && typeof patch === 'object' ? patch : {}), prefsVersion: 2 };
    const next = normalizePrefs(nextRaw);
    try {
      writeFileAtomicSync(this.prefsPath, JSON.stringify(next, null, 2));
    } catch {}
    if (patch && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'pinObserverToolbar')) {
      this.syncSidecarToolbarPin(next.pinObserverToolbar);
    }
    return next;
  }

  getAssetRootCandidates() {
    const list = [];
    const seen = new Set();
    const add = (dir) => {
      if (!dir) return;
      const resolved = path.resolve(dir);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) return;
      seen.add(key);
      try {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          list.push(resolved);
        }
      } catch {}
    };
    add(this.bundledAssetsDir);
    add(path.join(this.pluginDir, 'assets'));
    if (!this.isolatedAssets) {
      if (process.env.AG_HUB_HOME) {
        add(path.join(process.env.AG_HUB_HOME, 'plugins', 'gemini-neko-cockpit', 'assets'));
        add(path.join(process.env.AG_HUB_HOME, 'plugins', 'antigravity-observer', 'assets'));
      }
      add(path.join(os.homedir(), '.ag-plugin-hub', 'plugins', 'gemini-neko-cockpit', 'assets'));
      add(path.join(os.homedir(), '.ag-plugin-hub', 'plugins', 'antigravity-observer', 'assets'));
    }
    return list;
  }

  resolveBundledAssetPath(...segments) {
    for (const root of this.getAssetRootCandidates()) {
      const candidate = path.join(root, ...segments);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {}
    }
    return path.join(this.pluginDir, 'assets', ...segments);
  }

  syncBundledAssetsIfNeeded() {
    if (!this.syncBundledAssets) return;
    try {
      if (!fs.existsSync(this.pluginDir)) return;
      const destRoot = path.join(this.pluginDir, 'assets');
      const now = Date.now();
      if (this.lastAssetsSyncAt > 0 && now - this.lastAssetsSyncAt < 10000 && fs.existsSync(path.join(destRoot, 'frames', 'idle.webp'))) {
        return;
      }
      const destKey = process.platform === 'win32' ? path.resolve(destRoot).toLowerCase() : path.resolve(destRoot);
      const candidates = this.getAssetRootCandidates();
      const srcRoot = candidates.find((r) => {
        const rk = process.platform === 'win32' ? path.resolve(r).toLowerCase() : path.resolve(r);
        return rk !== destKey && fs.existsSync(path.join(r, 'frames', 'idle.webp'));
      }) || '';
      if (!srcRoot) return;
      const srcKey = process.platform === 'win32' ? path.resolve(srcRoot).toLowerCase() : path.resolve(srcRoot);
      if (srcKey === destKey) return;

      const relFiles = [['logo.png']];
      for (const name of FRAME_KEYS) {
        relFiles.push(['frames', `${name}.webp`]);
      }
      for (const skinId of BUILTIN_SKINS) {
        if (skinId === 'purple') continue;
        for (const name of FRAME_KEYS) {
          relFiles.push(['skins', skinId, `${name}.webp`]);
        }
      }
      for (const name of SOUND_FILES) {
        relFiles.push(['sounds', `${name}.wav`]);
      }

      for (const segs of relFiles) {
        try {
          const srcFile = path.join(srcRoot, ...segs);
          if (!fs.existsSync(srcFile)) continue;
          const srcSt = fs.statSync(srcFile);
          if (!srcSt.isFile() || srcSt.size <= 0) continue;
          const destFile = path.join(destRoot, ...segs);
          let needCopy = true;
          try {
            if (fs.existsSync(destFile)) {
              const destSt = fs.statSync(destFile);
              if (destSt.isFile() && destSt.size === srcSt.size) needCopy = false;
            }
          } catch {}
          if (!needCopy) continue;
          fs.mkdirSync(path.dirname(destFile), { recursive: true });
          fs.copyFileSync(srcFile, destFile);
        } catch {}
      }
      this.lastAssetsSyncAt = Date.now();
    } catch {}
  }

  loadBootAssets(prefs) {
    this.syncBundledAssetsIfNeeded();
    const builtinSkins = { purple: {}, heterochromia: {} };
    for (const name of FRAME_KEYS) {
      const purplePath = this.resolveBundledAssetPath('frames', `${name}.webp`);
      const purpleUrl = readImageDataUrl(purplePath, 2 * 1024 * 1024);
      if (purpleUrl) builtinSkins.purple[name] = purpleUrl;

      const heteroPath = this.resolveBundledAssetPath('skins', 'heterochromia', `${name}.webp`);
      const heteroUrl = readImageDataUrl(heteroPath, 2 * 1024 * 1024);
      if (heteroUrl) builtinSkins.heterochromia[name] = heteroUrl;
      else if (purpleUrl) builtinSkins.heterochromia[name] = purpleUrl;
    }

    const activeSkin = (prefs && BUILTIN_SKINS.includes(prefs.skin)) ? prefs.skin : 'purple';
    const defaultFrames = {};
    const frames = {};
    const customFrames = (prefs && prefs.customFrames) || {};
    for (const name of FRAME_KEYS) {
      const defUrl = builtinSkins[activeSkin][name] || builtinSkins.purple[name] || '';
      if (defUrl) defaultFrames[name] = defUrl;

      const customUrl = customFrames[name] ? readImageDataUrl(customFrames[name], 6 * 1024 * 1024) : '';
      if (customUrl) {
        frames[name] = customUrl;
      } else if (defUrl) {
        frames[name] = defUrl;
      }
    }

    const sounds = {};
    for (const name of SOUND_FILES) {
      const sp = this.resolveBundledAssetPath('sounds', `${name}.wav`);
      const b64 = readBase64Asset(sp, 2 * 1024 * 1024);
      if (b64) {
        sounds[name] = b64;
      }
    }

    const customSounds = { press: null, release: null, complete: null, review: null };
    for (const slot of CUSTOM_SOUND_SLOTS) {
      const fp = prefs && prefs.customSounds && prefs.customSounds[slot]
        ? prefs.customSounds[slot]
        : (slot === 'release' && prefs ? prefs.customAudioPath : '');
      if (!fp) continue;
      const ext = path.extname(fp).toLowerCase();
      const mime = AUDIO_MIME_MAP[ext] || '';
      const b64 = mime ? readBase64Asset(fp, 8 * 1024 * 1024) : '';
      if (b64) {
        customSounds[slot] = {
          path: fp,
          name: (prefs && prefs.customSoundNames && prefs.customSoundNames[slot]) || path.basename(fp),
          mime,
          b64
        };
      }
    }
    const customAudio = customSounds.release || customSounds.press || null;

    return { frames, defaultFrames, builtinSkins, sounds, customAudio, customSounds };
  }

  getBootPayload({ sidecarInfo = null, runtimeMode = 'cdp', injectionStatus = null } = {}) {
    const prefs = this.loadPrefs();
    const assets = this.loadBootAssets(prefs);
    return {
      ok: true,
      prefs,
      frames: assets.frames,
      defaultFrames: assets.defaultFrames,
      builtinSkins: assets.builtinSkins,
      sounds: assets.sounds,
      customAudio: assets.customAudio,
      customSounds: assets.customSounds,
      sidecarInfo,
      runtimeMode,
      injectionStatus
    };
  }

  recordTurnQuota(entry) {
    try {
      if (!entry || typeof entry !== 'object') return { ok: false };
      const convId = String(entry.convId || '').trim().toLowerCase();
      if (!convId) return { ok: false };
      let list = [];
      try {
        if (fs.existsSync(this.promptQuotaLogPath)) {
          const raw = JSON.parse(fs.readFileSync(this.promptQuotaLogPath, 'utf8'));
          if (Array.isArray(raw)) list = raw;
        }
      } catch {}
      const nowAt = Number(entry.at) || Date.now();
      const dup = list.some(
        (r) => r && String(r.convId || '').toLowerCase() === convId && Math.abs((Number(r.at) || 0) - nowAt) < 15000
      );
      if (!dup) {
        list.push({
          convId,
          delta5h: typeof entry.delta5h === 'number' ? entry.delta5h : null,
          deltaWeek: typeof entry.deltaWeek === 'number' ? entry.deltaWeek : null,
          deltaTokens: Number(entry.deltaTokens) || 0,
          model: String(entry.model || ''),
          at: nowAt
        });
        if (list.length > 2000) list = list.slice(list.length - 2000);
        writeFileAtomicSync(this.promptQuotaLogPath, JSON.stringify(list));
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  uploadCustomFrame(payload = {}) {
    try {
      const { frameKey, fileName, dataBase64, dataUrl } = (payload && typeof payload === 'object') ? payload : {};
      if (frameKey && !FRAME_KEYS.includes(frameKey)) {
        return { ok: false, error: '不支持的形象槽位' };
      }
      const key = frameKey || 'idle';
      const ext = path.extname(String(fileName || '')).toLowerCase();
      const mime = IMAGE_MIME_MAP[ext];
      if (!mime) {
        return { ok: false, error: '不支持的图片格式' };
      }
      const buf = decodeBase64Payload(dataBase64 !== undefined ? dataBase64 : dataUrl);
      if (!buf || buf.length <= 0 || buf.length > 6 * 1024 * 1024) {
        return { ok: false, error: '图片为空或超过 6MB 限制' };
      }
      fs.mkdirSync(this.customAssetsDir, { recursive: true });
      for (const existingExt of Object.keys(IMAGE_MIME_MAP)) {
        const oldFile = path.join(this.customAssetsDir, `${key}${existingExt}`);
        if (fs.existsSync(oldFile)) {
          try { fs.rmSync(oldFile, { force: true }); } catch {}
        }
      }
      const destPath = path.join(this.customAssetsDir, `${key}${ext}`);
      writeFileAtomicSync(destPath, buf);
      const resolvedDataUrl = readImageDataUrl(destPath, 6 * 1024 * 1024);
      if (!resolvedDataUrl) {
        return { ok: false, error: '读取自定义图片失败' };
      }
      const current = this.loadPrefs();
      const nextCustomFrames = { ...(current.customFrames || {}), [key]: destPath };
      const prefs = this.savePrefs({ customFrames: nextCustomFrames });
      return { ok: true, frameKey: key, dataUrl: resolvedDataUrl, prefs };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '上传自定义图片失败' };
    }
  }

  resetCustomFrames(input = {}) {
    try {
      const frameKey = typeof input === 'string'
        ? input
        : (input && typeof input === 'object' ? (input.frameKey || input.slot || '') : '');
      const current = this.loadPrefs();
      const nextCustomFrames = { ...(current.customFrames || {}) };
      const targets = (frameKey && FRAME_KEYS.includes(frameKey)) ? [frameKey] : FRAME_KEYS;
      for (const k of targets) {
        if (nextCustomFrames[k] && isPathInsideDir(nextCustomFrames[k], this.customAssetsDir)) {
          try { fs.rmSync(nextCustomFrames[k], { force: true }); } catch {}
        }
        for (const existingExt of Object.keys(IMAGE_MIME_MAP)) {
          const cand = path.join(this.customAssetsDir, `${k}${existingExt}`);
          if (fs.existsSync(cand)) {
            try { fs.rmSync(cand, { force: true }); } catch {}
          }
        }
        nextCustomFrames[k] = '';
      }
      const prefs = this.savePrefs({ customFrames: nextCustomFrames });
      const assets = this.loadBootAssets(prefs);
      return {
        ok: true,
        prefs,
        frames: assets.frames,
        defaultFrames: assets.defaultFrames,
        builtinSkins: assets.builtinSkins
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '恢复默认形象失败' };
    }
  }

  uploadCustomAudio(payload = {}) {
    try {
      const { slot, fileName, dataBase64, dataUrl } = (payload && typeof payload === 'object') ? payload : {};
      if (slot && !CUSTOM_SOUND_SLOTS.includes(slot)) {
        return { ok: false, error: '不支持的音效槽位' };
      }
      const key = slot || 'release';
      const ext = path.extname(String(fileName || '')).toLowerCase();
      const mime = AUDIO_MIME_MAP[ext];
      if (!mime) {
        return { ok: false, error: '不支持的音频格式' };
      }
      const buf = decodeBase64Payload(dataBase64 !== undefined ? dataBase64 : dataUrl);
      if (!buf || buf.length <= 0 || buf.length > 8 * 1024 * 1024) {
        return { ok: false, error: '音频文件为空或超过 8MB 限制' };
      }
      fs.mkdirSync(this.customSoundsDir, { recursive: true });
      for (const existingExt of Object.keys(AUDIO_MIME_MAP)) {
        const oldFile = path.join(this.customSoundsDir, `${key}${existingExt}`);
        if (fs.existsSync(oldFile)) {
          try { fs.rmSync(oldFile, { force: true }); } catch {}
        }
      }
      const destPath = path.join(this.customSoundsDir, `${key}${ext}`);
      writeFileAtomicSync(destPath, buf);
      const b64 = readBase64Asset(destPath, 8 * 1024 * 1024);
      if (!b64) {
        return { ok: false, error: '读取自定义音频失败' };
      }

      const safeDisplayName = path.basename(String(fileName || `${key}${ext}`)).trim().slice(0, 120) || `${key}${ext}`;
      const current = this.loadPrefs();
      const nextCustomSounds = { ...(current.customSounds || {}), [key]: destPath };
      const nextCustomSoundNames = { ...(current.customSoundNames || {}), [key]: safeDisplayName };
      const patch = {
        customSounds: nextCustomSounds,
        customSoundNames: nextCustomSoundNames,
        soundEnabled: true
      };
      if (key === 'press' || key === 'release') {
        patch.soundSet = 'custom';
      }
      if (key === 'release') {
        patch.customAudioPath = destPath;
      }
      if (key === 'complete') {
        patch.completionSound = true;
      }
      if (key === 'review') {
        patch.reviewAlertEnabled = true;
        patch.reviewAlertSound = true;
      }
      const prefs = this.savePrefs(patch);
      const assets = this.loadBootAssets(prefs);
      return {
        ok: true,
        slot: key,
        prefs,
        customSound: assets.customSounds[key],
        customSounds: assets.customSounds,
        customAudio: assets.customAudio
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '上传自定义音频失败' };
    }
  }

  resetCustomAudio(input = {}) {
    try {
      const slot = typeof input === 'string'
        ? input
        : (input && typeof input === 'object' ? (input.slot || '') : '');
      const current = this.loadPrefs();
      const nextCustomSounds = { ...(current.customSounds || {}) };
      const nextCustomSoundNames = { ...(current.customSoundNames || {}) };
      const targets = (slot && CUSTOM_SOUND_SLOTS.includes(slot)) ? [slot] : CUSTOM_SOUND_SLOTS;
      for (const k of targets) {
        if (nextCustomSounds[k] && isPathInsideDir(nextCustomSounds[k], this.customSoundsDir)) {
          try { fs.rmSync(nextCustomSounds[k], { force: true }); } catch {}
        }
        for (const existingExt of Object.keys(AUDIO_MIME_MAP)) {
          const cand = path.join(this.customSoundsDir, `${k}${existingExt}`);
          if (fs.existsSync(cand)) {
            try { fs.rmSync(cand, { force: true }); } catch {}
          }
        }
        nextCustomSounds[k] = '';
        nextCustomSoundNames[k] = '';
      }
      const patch = {
        customSounds: nextCustomSounds,
        customSoundNames: nextCustomSoundNames
      };
      if (targets.includes('release')) {
        patch.customAudioPath = '';
      }
      const prefs = this.savePrefs(patch);
      const assets = this.loadBootAssets(prefs);
      return {
        ok: true,
        slot: slot || '',
        prefs,
        customSounds: assets.customSounds,
        customAudio: assets.customAudio
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '恢复默认音效失败' };
    }
  }

  listRecentConversations(statusPayload) {
    const list = statusPayload && Array.isArray(statusPayload.conversations)
      ? statusPayload.conversations
      : [];
    return list.slice(0, 12).map((c) => ({
      id: c.id,
      title: c.title || c.firstPrompt || String(c.id || '').slice(0, 8),
      rounds: c.rounds || c.promptCount || 0,
      steps: c.steps || 0,
      contextPct: (c.contextRatio !== null && c.contextRatio !== undefined)
        ? Math.round(c.contextRatio * 1000) / 10
        : null,
      totalTokens: c.totalTokens || 0,
      cacheHitPct: c.cacheHitPct ?? null
    }));
  }
}

module.exports = {
  HudHostBridge,
  DEFAULT_PREFS,
  DEFAULT_ANCHOR,
  FRAME_KEYS,
  CUSTOM_SOUND_SLOTS,
  BUILTIN_SKINS,
  SOUND_FILES,
  AUDIO_MIME_MAP,
  IMAGE_MIME_MAP,
  normalizePrefs,
  getBase64AssetCacheStats
};
