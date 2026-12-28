// ===== GEMINI_NEKO_HUD_BEGIN =====
(function () {
  try {
    const electron = require('electron');
    const ipcMain = electron && electron.ipcMain;
    if (!ipcMain || globalThis.__GEMINI_NEKO_MAIN_BRIDGE__) return;
    globalThis.__GEMINI_NEKO_MAIN_BRIDGE__ = true;

    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const http = require('http');
    const https = require('https');

    const PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'gemini-neko-cockpit');
    const PREFS_PATH = path.join(PLUGIN_DIR, 'hud_prefs.json');
    const SIDECAR_MANIFEST_PATH = path.join(PLUGIN_DIR, 'sidecars', 'neko-cockpit', 'sidecar.json');
    const PROMPT_QUOTA_LOG_PATH = path.join(PLUGIN_DIR, 'prompt_quota_log.json');
    const CUSTOM_ASSETS_DIR = path.join(PLUGIN_DIR, 'assets', 'custom');
    const CUSTOM_SOUNDS_DIR = path.join(PLUGIN_DIR, 'assets', 'custom_sounds');
    const RUNTIME_PTR_PATH = path.join(PLUGIN_DIR, 'runtime_server.json');
    const DAILY_CACHE_PATH = path.join(PLUGIN_DIR, 'daily_tokens_cache.json');
    const ACCOUNT_QUOTAS_PATH = path.join(PLUGIN_DIR, 'account_quotas.json');
    const MAX_REMEMBERED_ACCOUNTS = 4;
    const DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
    const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    const PROJECTS_DIR = path.join(os.homedir(), '.gemini', 'config', 'projects');

    function tryRequireDistMod(name) {
      try { return require('./' + name); } catch {}
      const distDirs = [];
      try {
        if (electron && electron.app && typeof electron.app.getAppPath === 'function') {
          const ap = electron.app.getAppPath();
          if (ap) distDirs.push(path.join(ap, 'dist'));
        }
      } catch {}
      try {
        if (require.main && require.main.filename) {
          distDirs.push(path.dirname(require.main.filename));
        }
      } catch {}
      for (const dir of distDirs) {
        try {
          return require(path.join(dir, name));
        } catch {}
      }
      return null;
    }

    function getActiveWslDistro() {
      if (process.platform !== 'win32') return '';
      try {
        const wslMod = tryRequireDistMod('wsl');
        if (wslMod && typeof wslMod.getActiveWslDistro === 'function') {
          const d = wslMod.getActiveWslDistro();
          if (typeof d === 'string' && d.trim()) return d.trim();
        }
      } catch {}
      return '';
    }

    let _wslHomeCache = { distro: '', homePosix: '', authoritative: false, resolving: false };

    function toWslUncPath(distro, posixPath) {
      const cleanPosix = String(posixPath || '/').startsWith('/') ? String(posixPath || '/') : `/${posixPath}`;
      try {
        const wslMod = tryRequireDistMod('wsl');
        if (wslMod && typeof wslMod.distroToWindowsPath === 'function') {
          return wslMod.distroToWindowsPath(cleanPosix, distro);
        }
      } catch {}
      return `\\\\wsl.localhost\\${distro}${cleanPosix.replace(/\//g, '\\')}`;
    }

    function kickResolveWslHome(distro) {
      if (!distro || _wslHomeCache.resolving) return;
      if (_wslHomeCache.distro === distro && _wslHomeCache.authoritative && _wslHomeCache.homePosix) return;
      try {
        const wslMod = tryRequireDistMod('wsl');
        if (!wslMod || typeof wslMod.getDistroHome !== 'function') return;
        _wslHomeCache.resolving = true;
        Promise.resolve(wslMod.getDistroHome(distro))
          .then((home) => {
            if (typeof home === 'string' && home.startsWith('/')) {
              _wslHomeCache = { distro, homePosix: home.replace(/\/+$/, '') || '/', authoritative: true, resolving: false };
            } else {
              _wslHomeCache.resolving = false;
            }
          })
          .catch(() => {
            _wslHomeCache.resolving = false;
          });
      } catch {
        _wslHomeCache.resolving = false;
      }
    }

    function getWslHomePosixSync(distro) {
      if (!distro) return '';
      if (_wslHomeCache.distro === distro && _wslHomeCache.homePosix) {
        if (!_wslHomeCache.authoritative) kickResolveWslHome(distro);
        return _wslHomeCache.homePosix;
      }
      kickResolveWslHome(distro);
      const probeMarkers = ['.antigravity-server', '.gemini'];
      try {
        for (const marker of probeMarkers) {
          const homeRoot = toWslUncPath(distro, '/home');
          if (fs.existsSync(homeRoot)) {
            for (const ent of fs.readdirSync(homeRoot, { withFileTypes: true })) {
              if (!ent.isDirectory()) continue;
              const candPosix = `/home/${ent.name}`;
              if (fs.existsSync(toWslUncPath(distro, `${candPosix}/${marker}`))) {
                _wslHomeCache = { distro, homePosix: candPosix, authoritative: false, resolving: _wslHomeCache.resolving };
                return candPosix;
              }
            }
          }
          if (fs.existsSync(toWslUncPath(distro, `/root/${marker}`))) {
            _wslHomeCache = { distro, homePosix: '/root', authoritative: false, resolving: _wslHomeCache.resolving };
            return '/root';
          }
        }
      } catch {}
      return '/root';
    }

    function getActiveRuntimePaths() {
      const distro = getActiveWslDistro();
      if (!distro) {
        return {
          isWsl: false,
          distro: '',
          pluginDir: PLUGIN_DIR,
          sidecarManifestPath: SIDECAR_MANIFEST_PATH,
          runtimePtrPath: RUNTIME_PTR_PATH,
          sidecarDataDir: path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data'),
          daemonDir: DAEMON_DIR,
          brainDir: BRAIN_DIR,
          projectsDir: PROJECTS_DIR,
          promptQuotaLogPath: PROMPT_QUOTA_LOG_PATH,
          dailyCachePath: DAILY_CACHE_PATH
        };
      }
      const homePosix = getWslHomePosixSync(distro);
      const homeWin = toWslUncPath(distro, homePosix);
      const wslPluginDir = path.join(homeWin, '.gemini', 'config', 'plugins', 'gemini-neko-cockpit');
      const safeDistro = distro.replace(/[^a-zA-Z0-9_-]/g, '_');
      return {
        isWsl: true,
        distro,
        pluginDir: wslPluginDir,
        sidecarManifestPath: path.join(wslPluginDir, 'sidecars', 'neko-cockpit', 'sidecar.json'),
        runtimePtrPath: path.join(wslPluginDir, 'runtime_server.json'),
        sidecarDataDir: path.join(homeWin, '.gemini', 'antigravity', 'sidecar_data'),
        daemonDir: path.join(homeWin, '.gemini', 'antigravity', 'daemon'),
        brainDir: path.join(homeWin, '.gemini', 'antigravity', 'brain'),
        projectsDir: path.join(homeWin, '.gemini', 'config', 'projects'),
        promptQuotaLogPath: path.join(wslPluginDir, 'prompt_quota_log.json'),
        dailyCachePath: path.join(PLUGIN_DIR, `daily_tokens_cache.wsl_${safeDistro}.json`)
      };
    }
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const SENDER_UUID_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![/a-z0-9_-])/i;
    const FRAME_KEYS = ['idle', 'eat', 'grin', 'xd', 'wait'];
    const CUSTOM_SOUND_SLOTS = ['press', 'release', 'complete', 'review'];
    const BUILTIN_SKINS = ['purple', 'heterochromia'];
    const BUNDLED_ASSETS_DIR = (() => {
      try {
        if (typeof __dirname !== 'string' || !__dirname) return '';
        const cand = path.resolve(__dirname, '..', 'assets');
        if (cand.toLowerCase().includes('.asar')) return '';
        return fs.existsSync(path.join(cand, 'frames', 'idle.webp')) ? cand : '';
      } catch {
        return '';
      }
    })();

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

    function readJsonSafe(filePath) {
      try {
        if (!fs.existsSync(filePath)) return null;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch {
        return null;
      }
    }

    function normalizeAnchor(raw, prefsVersion) {
      if (!raw || typeof raw !== 'object') return { ...DEFAULT_ANCHOR };
      const hAnchor = raw.hAnchor === 'left' ? 'left' : 'right';
      const vAnchor = raw.vAnchor === 'top' ? 'top' : 'bottom';
      let hDist = Number.isFinite(Number(raw.hDist)) ? Math.max(0, Math.min(4000, Math.round(Number(raw.hDist)))) : DEFAULT_ANCHOR.hDist;
      let vDist = Number.isFinite(Number(raw.vDist)) ? Math.max(0, Math.min(4000, Math.round(Number(raw.vDist)))) : DEFAULT_ANCHOR.vDist;
      // Migrate old v1 default/snapped margin (e.g. 14/16, 26) to flush bottom-right (0, 0)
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
        const nm = raw && typeof raw === 'object' && typeof raw[k] === 'string' ? raw[k].trim().slice(0, 120) : '';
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
      merged.skin = BUILTIN_SKINS.includes(merged.skin) ? merged.skin : 'purple';
      merged.anchor = normalizeAnchor(merged.anchor, rawVer);
      const pats = Number(merged.patCount);
      merged.patCount = Number.isFinite(pats) && pats >= 0 ? Math.floor(pats) : 0;
      merged.customDialogues = normalizeCustomDialogues(merged.customDialogues);
      merged.customFrames = normalizeCustomFrames(merged.customFrames);
      return merged;
    }

    function loadPrefs() {
      const saved = readJsonSafe(PREFS_PATH);
      const normalized = normalizePrefs(saved);
      if (saved && (!saved.prefsVersion || Number(saved.prefsVersion) < 2)) {
        try {
          fs.mkdirSync(PLUGIN_DIR, { recursive: true });
          fs.writeFileSync(PREFS_PATH, JSON.stringify(normalized, null, 2), 'utf8');
        } catch {}
      }
      return normalized;
    }

    function syncSidecarToolbarPinFile(manifestPath, enabled) {
      try {
        if (!manifestPath || !fs.existsSync(manifestPath)) return false;
        const raw = fs.readFileSync(manifestPath, 'utf8');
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
        const tmp = `${manifestPath}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        try {
          fs.renameSync(tmp, manifestPath);
        } catch {
          fs.copyFileSync(tmp, manifestPath);
          fs.rmSync(tmp, { force: true });
        }
        return true;
      } catch {
        return false;
      }
    }

    function syncSidecarToolbarPin(enabled) {
      const localChanged = syncSidecarToolbarPinFile(SIDECAR_MANIFEST_PATH, enabled);
      const envPaths = getActiveRuntimePaths();
      const wslChanged = envPaths.isWsl ? syncSidecarToolbarPinFile(envPaths.sidecarManifestPath, enabled) : false;
      return localChanged || wslChanged;
    }

    function savePrefs(patch) {
      const current = loadPrefs();
      const nextRaw = { ...current, ...(patch && typeof patch === 'object' ? patch : {}), prefsVersion: 2 };
      const next = normalizePrefs(nextRaw);
      try {
        fs.mkdirSync(PLUGIN_DIR, { recursive: true });
        const tmp = `${PREFS_PATH}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
        try {
          fs.renameSync(tmp, PREFS_PATH);
        } catch {
          fs.copyFileSync(tmp, PREFS_PATH);
          fs.rmSync(tmp, { force: true });
        }
      } catch {}
      if (patch && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'pinObserverToolbar')) {
        syncSidecarToolbarPin(next.pinObserverToolbar);
      }
      return next;
    }

    function readBase64Asset(absPath, maxBytes = 8 * 1024 * 1024) {
      try {
        if (!absPath || !fs.existsSync(absPath)) return '';
        const st = fs.statSync(absPath);
        if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return '';
        return fs.readFileSync(absPath).toString('base64');
      } catch {
        return '';
      }
    }

    function readImageDataUrl(absPath, maxBytes = 6 * 1024 * 1024) {
      if (!absPath) return '';
      const ext = path.extname(absPath).toLowerCase();
      const mime = IMAGE_MIME_MAP[ext];
      if (!mime) return '';
      const b64 = readBase64Asset(absPath, maxBytes);
      return b64 ? `data:${mime};base64,${b64}` : '';
    }

    function getAssetRootCandidates() {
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
      add(BUNDLED_ASSETS_DIR);
      add(path.join(PLUGIN_DIR, 'assets'));
      if (process.env.AG_HUB_HOME) {
        add(path.join(process.env.AG_HUB_HOME, 'plugins', 'gemini-neko-cockpit', 'assets'));
        add(path.join(process.env.AG_HUB_HOME, 'plugins', 'antigravity-observer', 'assets'));
      }
      add(path.join(os.homedir(), '.ag-plugin-hub', 'plugins', 'gemini-neko-cockpit', 'assets'));
      add(path.join(os.homedir(), '.ag-plugin-hub', 'plugins', 'antigravity-observer', 'assets'));
      return list;
    }

    function resolveBundledAssetPath(...segments) {
      for (const root of getAssetRootCandidates()) {
        const candidate = path.join(root, ...segments);
        try {
          if (fs.existsSync(candidate)) return candidate;
        } catch {}
      }
      return path.join(PLUGIN_DIR, 'assets', ...segments);
    }

    let lastAssetsSyncAt = 0;

    function syncBundledAssetsIfNeeded() {
      try {
        const destRoot = path.join(PLUGIN_DIR, 'assets');
        const now = Date.now();
        if (lastAssetsSyncAt > 0 && now - lastAssetsSyncAt < 10000 && fs.existsSync(path.join(destRoot, 'frames', 'idle.webp'))) {
          return;
        }
        const destKey = process.platform === 'win32' ? path.resolve(destRoot).toLowerCase() : path.resolve(destRoot);
        const srcRoot = BUNDLED_ASSETS_DIR || getAssetRootCandidates().find((r) => {
          const rk = process.platform === 'win32' ? path.resolve(r).toLowerCase() : path.resolve(r);
          return rk !== destKey;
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
        lastAssetsSyncAt = Date.now();
      } catch {}
    }

    syncBundledAssetsIfNeeded();

    function loadBootAssets(prefs) {
      syncBundledAssetsIfNeeded();
      const builtinSkins = { purple: {}, heterochromia: {} };
      for (const name of FRAME_KEYS) {
        const purplePath = resolveBundledAssetPath('frames', `${name}.webp`);
        const purpleUrl = readImageDataUrl(purplePath, 2 * 1024 * 1024);
        if (purpleUrl) builtinSkins.purple[name] = purpleUrl;

        const heteroPath = resolveBundledAssetPath('skins', 'heterochromia', `${name}.webp`);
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
        const sp = resolveBundledAssetPath('sounds', `${name}.wav`);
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

    function isPidAlive(pid) {
      const n = Number(pid);
      if (!Number.isFinite(n) || n <= 0) return false;
      try {
        process.kill(n, 0);
        return true;
      } catch (e) {
        return e && e.code === 'EPERM';
      }
    }

    function findSidecarServerInfo() {
      const envPaths = getActiveRuntimePaths();
      if (envPaths.isWsl) {
        const wslCandidates = [
          envPaths.runtimePtrPath,
          path.join(envPaths.sidecarDataDir, 'gemini-neko-cockpit', 'neko-cockpit', 'data', 'server_info.json'),
          path.join(envPaths.sidecarDataDir, 'ag-hub-ext-gemini-neko-cockpit', 'neko-cockpit', 'data', 'server_info.json')
        ];
        const ranked = [];
        for (const p of wslCandidates) {
          try {
            if (!fs.existsSync(p)) continue;
            const st = fs.statSync(p);
            const info = readJsonSafe(p);
            if (info && info.port) {
              ranked.push({
                info: { ...info, host: info.host || '127.0.0.1', isWsl: true, wslDistro: envPaths.distro },
                mtimeMs: st.mtimeMs || 0
              });
            }
          } catch {}
        }
        if (ranked.length > 0) {
          ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);
          return ranked[0].info;
        }
        const winBridge = readJsonSafe(RUNTIME_PTR_PATH);
        if (winBridge && winBridge.port && winBridge.wslDistro === envPaths.distro) {
          return { ...winBridge, host: winBridge.host || '127.0.0.1', isWsl: true };
        }
        return null;
      }

      const candidates = [
        RUNTIME_PTR_PATH,
        path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'gemini-neko-cockpit', 'neko-cockpit', 'data', 'server_info.json'),
        path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'ag-hub-ext-gemini-neko-cockpit', 'neko-cockpit', 'data', 'server_info.json')
      ];
      for (const p of candidates) {
        const info = readJsonSafe(p);
        if (!info || !info.port || info.wslDistro) continue;
        if (!info.pid || isPidAlive(info.pid)) {
          return info;
        }
      }
      return null;
    }

    function httpJsonRequest({ host = '127.0.0.1', port, path: reqPath, method = 'GET', headers = {}, body = null, useHttps = false, timeoutMs = 1500 }) {
      return new Promise((resolve) => {
        const mod = useHttps ? https : http;
        const opts = {
          hostname: host,
          port: Number(port),
          path: reqPath,
          method,
          headers: { Accept: 'application/json', ...headers },
          timeout: timeoutMs,
          ...(useHttps ? { rejectUnauthorized: false } : {})
        };
        const req = mod.request(opts, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (res.statusCode < 200 || res.statusCode >= 300) {
              resolve({ ok: false, status: res.statusCode, error: raw || `HTTP ${res.statusCode}` });
              return;
            }
            try {
              resolve({ ok: true, status: res.statusCode, data: raw ? JSON.parse(raw) : {} });
            } catch {
              resolve({ ok: false, status: res.statusCode, error: 'Invalid JSON' });
            }
          });
        });
        req.on('timeout', () => {
          req.destroy();
          resolve({ ok: false, status: 0, error: 'Timeout' });
        });
        req.on('error', (err) => resolve({ ok: false, status: 0, error: err.message }));
        if (body !== null) {
          req.write(typeof body === 'string' ? body : JSON.stringify(body));
        }
        req.end();
      });
    }

    // --- Direct fallback against Language Server + transcript.jsonl when sidecar isn't up yet ---
    let cachedHub = { info: null, checkedAt: 0, daemonDir: '' };
    function discoverLiveHubDaemon() {
      try {
        const lsMod = tryRequireDistMod('languageServer');
        if (lsMod && typeof lsMod.getLsPort === 'function' && typeof lsMod.getLsCsrfToken === 'function') {
          const port = Number(lsMod.getLsPort());
          const csrfToken = String(lsMod.getLsCsrfToken() || '').trim();
          if (port > 0 && csrfToken) {
            return { httpPort: port, httpsPort: 0, csrfToken, pid: 0, source: 'main-process' };
          }
        }
      } catch {}

      const envPaths = getActiveRuntimePaths();
      const daemonDir = envPaths.daemonDir;
      const now = Date.now();
      if (
        cachedHub.info &&
        cachedHub.daemonDir === daemonDir &&
        now - cachedHub.checkedAt < 10000 &&
        (envPaths.isWsl || isPidAlive(cachedHub.info.pid))
      ) {
        return cachedHub.info;
      }
      try {
        if (!fs.existsSync(daemonDir)) return null;
        const files = fs.readdirSync(daemonDir)
          .filter((n) => n.startsWith('hub_') && n.endsWith('.json'))
          .map((n) => {
            const fp = path.join(daemonDir, n);
            try {
              const st = fs.statSync(fp);
              return { fp, mtimeMs: st.mtimeMs };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const f of files) {
          const info = readJsonSafe(f.fp);
          if (info && info.csrfToken && (info.httpPort || info.httpsPort) && (envPaths.isWsl || isPidAlive(info.pid))) {
            cachedHub = { info, checkedAt: now, daemonDir };
            return info;
          }
        }
      } catch {}
      return null;
    }

    async function callLsFallback(method, bodyObj) {
      const hub = discoverLiveHubDaemon();
      if (!hub) return null;
      const headers = {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': hub.csrfToken
      };
      const reqPath = `/exa.language_server_pb.LanguageServerService/${method}`;
      if (hub.httpPort) {
        const res = await httpJsonRequest({
          port: hub.httpPort,
          path: reqPath,
          method: 'POST',
          headers,
          body: bodyObj || {},
          useHttps: false,
          timeoutMs: 2500
        });
        if (res.ok) return res.data;
      }
      if (hub.httpsPort) {
        const res = await httpJsonRequest({
          port: hub.httpsPort,
          path: reqPath,
          method: 'POST',
          headers,
          body: bodyObj || {},
          useHttps: true,
          timeoutMs: 2500
        });
        if (res.ok) return res.data;
      }
      return null;
    }

    function parseDurationMs(val) {
      if (typeof val === 'number' && Number.isFinite(val)) return val;
      if (typeof val !== 'string') return 0;
      const m = /^([\d.]+)s$/i.exec(val.trim());
      if (!m) return 0;
      const sec = parseFloat(m[1]);
      return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
    }

    const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

    function formatLocalDateKey(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return '';
      const d = new Date(n);
      if (Number.isNaN(d.getTime())) return '';
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }

    function getWeekdayZh(dateKey) {
      if (!dateKey || typeof dateKey !== 'string') return '';
      const parts = dateKey.split('-');
      if (parts.length !== 3) return '';
      const y = Number(parts[0]);
      const m = Number(parts[1]);
      const d = Number(parts[2]);
      if (!y || !m || !d) return '';
      return WEEKDAY_ZH[new Date(y, m - 1, d).getDay()] || '';
    }

    function calcCacheHitPct(inTok, cacheTok) {
      const i = Number(inTok) || 0;
      const c = Number(cacheTok) || 0;
      const denom = i + c;
      if (denom <= 0) return null;
      const pct = (c / denom) * 100;
      return pct >= 100 ? 100 : Math.round(pct * 10) / 10;
    }

    function parseTranscriptDailyUsage(tp, st) {
      const dailyUsage = {};
      let isSubagent = false;
      try {
        const raw = fs.readFileSync(tp, 'utf8');
        const lines = raw.split('\n');
        let lastParsedStepIndex = -1;
        let lastPlannerStepTok = null;
        let lastPlannerStepDateKey = '';
        let lastActiveMs = 0;
        let promptCount = 0;
        let isFirstLine = true;

        const getBucket = (dk) => {
          if (!dk) return null;
          let b = dailyUsage[dk];
          if (!b) {
            b = { inTok: 0, cacheTok: 0, outTok: 0, rounds: 0, steps: 0, models: {} };
            dailyUsage[dk] = b;
          }
          return b;
        };

        for (const ln of lines) {
          const s = ln.trim();
          if (!s) continue;
          const hasUser = s.includes('"type":"USER_INPUT"');
          const hasPlanner = s.includes('"type":"PLANNER_RESPONSE"');
          const hasSystem = s.includes('"type":"SYSTEM_MESSAGE"');
          if (!hasUser && !hasPlanner && !hasSystem && !isFirstLine) {
            isFirstLine = false;
            continue;
          }
          let obj;
          try {
            obj = JSON.parse(s);
          } catch {
            isFirstLine = false;
            continue;
          }
          const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : -1;
          const isRepeatStep = stepIdx >= 0 && stepIdx === lastParsedStepIndex;
          const createdMs = typeof obj.created_at === 'string' && obj.created_at ? (Date.parse(obj.created_at) || 0) : 0;
          if (createdMs >= lastActiveMs) lastActiveMs = createdMs;
          const type = obj.type || '';
          const content = typeof obj.content === 'string' ? obj.content : '';

          if (!isSubagent && promptCount === 0 && (type === 'SYSTEM_MESSAGE' || (isFirstLine && content.startsWith('The following is a <SYSTEM_MESSAGE>')))) {
            if (SENDER_UUID_RE.test(content)) isSubagent = true;
          }
          isFirstLine = false;

          if (type === 'USER_INPUT') {
            let clean = content;
            const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(clean);
            if (reqMatch) clean = reqMatch[1];
            clean = clean.trim();
            if (clean && !clean.startsWith('[AGY Cockpit Smart Handoff]')) {
              if (!isRepeatStep) {
                if (stepIdx >= 0) lastParsedStepIndex = stepIdx;
                promptCount += 1;
                if (!isSubagent) {
                  const uDay = formatLocalDateKey(createdMs || lastActiveMs || st.mtimeMs);
                  const ub = getBucket(uDay);
                  if (ub) ub.rounds += 1;
                }
              }
            }
            continue;
          }

          if (type === 'PLANNER_RESPONSE') {
            const inTok = typeof obj.input_tokens === 'number' && obj.input_tokens > 0 ? obj.input_tokens : 0;
            const cacheTok = typeof obj.cache_read_tokens === 'number' && obj.cache_read_tokens > 0 ? obj.cache_read_tokens : 0;
            const outTok = typeof obj.output_tokens === 'number' && obj.output_tokens > 0 ? obj.output_tokens : 0;
            const prevTok = (isRepeatStep && lastPlannerStepTok) ? lastPlannerStepTok : { inTok: 0, cacheTok: 0, outTok: 0 };
            const effIn = inTok > 0 ? inTok : prevTok.inTok;
            const effCache = cacheTok > 0 ? cacheTok : prevTok.cacheTok;
            const effOut = outTok > 0 ? outTok : prevTok.outTok;
            const deltaIn = effIn - prevTok.inTok;
            const deltaCache = effCache - prevTok.cacheTok;
            const deltaOut = effOut - prevTok.outTok;

            const rawDateKey = formatLocalDateKey(createdMs || lastActiveMs || st.mtimeMs);
            const hasPrev = Boolean(isRepeatStep && lastPlannerStepTok && (lastPlannerStepTok.inTok > 0 || lastPlannerStepTok.cacheTok > 0 || lastPlannerStepTok.outTok > 0));
            const stepDateKey = (hasPrev && lastPlannerStepDateKey) ? lastPlannerStepDateKey : rawDateKey;
            const db = getBucket(stepDateKey);
            if (db && !isRepeatStep) db.steps += 1;
            if (db && (deltaIn !== 0 || deltaCache !== 0 || deltaOut !== 0)) {
              db.inTok = Math.max(0, (db.inTok || 0) + deltaIn);
              db.cacheTok = Math.max(0, (db.cacheTok || 0) + deltaCache);
              db.outTok = Math.max(0, (db.outTok || 0) + deltaOut);
              const deltaTot = deltaIn + deltaCache + deltaOut;
              const rawModel = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : '';
              if (rawModel && deltaTot !== 0) {
                db.models[rawModel] = Math.max(0, (db.models[rawModel] || 0) + deltaTot);
              }
            }
            lastPlannerStepTok = { inTok: effIn, cacheTok: effCache, outTok: effOut };
            lastPlannerStepDateKey = stepDateKey;
            if (stepIdx >= 0) lastParsedStepIndex = stepIdx;
          }
        }
      } catch {}
      return { mtimeMs: st.mtimeMs, size: st.size, isSubagent, dailyUsage };
    }

    let dailyCacheState = { loaded: false, tzOffsetMin: new Date().getTimezoneOffset(), cachePath: '', entries: {}, lastScanAt: 0 };

    function ensureDailyCacheLoaded(cachePath) {
      const targetPath = cachePath || getActiveRuntimePaths().dailyCachePath;
      const curTz = new Date().getTimezoneOffset();
      if (dailyCacheState.loaded && dailyCacheState.tzOffsetMin === curTz && dailyCacheState.cachePath === targetPath) return;
      dailyCacheState = { loaded: true, tzOffsetMin: curTz, cachePath: targetPath, entries: {}, lastScanAt: 0 };
      const saved = readJsonSafe(targetPath);
      if (saved && saved.version === 1 && saved.tzOffsetMin === curTz && saved.entries && typeof saved.entries === 'object') {
        dailyCacheState.entries = saved.entries;
      }
    }

    function saveDailyCacheToDisk(cachePath) {
      const targetPath = cachePath || dailyCacheState.cachePath || getActiveRuntimePaths().dailyCachePath;
      try {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(
          tmp,
          JSON.stringify({ version: 1, tzOffsetMin: dailyCacheState.tzOffsetMin, savedAt: Date.now(), entries: dailyCacheState.entries }),
          'utf8'
        );
        try {
          fs.renameSync(tmp, targetPath);
        } catch {
          fs.copyFileSync(tmp, targetPath);
          fs.rmSync(tmp, { force: true });
        }
      } catch {}
    }

    async function getFallbackDailyTokens(reqDays = 14, forceRefresh = false) {
      const nDays = Math.max(1, Math.min(366, Number(reqDays) || 14));
      const envPaths = getActiveRuntimePaths();
      const brainDir = envPaths.brainDir;
      const cachePath = envPaths.dailyCachePath;
      ensureDailyCacheLoaded(cachePath);
      const now = Date.now();
      let dirty = false;

      if (forceRefresh || now - dailyCacheState.lastScanAt >= 2000) {
        dailyCacheState.lastScanAt = now;
        try {
          if (fs.existsSync(brainDir)) {
            const dirents = fs.readdirSync(brainDir, { withFileTypes: true });
            const seen = new Set();
            for (const d of dirents) {
              if (!d.isDirectory() || d.name.startsWith('.')) continue;
              const convId = d.name.toLowerCase();
              if (!UUID_RE.test(convId)) continue;
              seen.add(convId);
              const tp = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
              let st = null;
              try {
                if (fs.existsSync(tp)) st = fs.statSync(tp);
              } catch {}
              if (!st || !st.isFile()) continue;
              const prev = dailyCacheState.entries[convId];
              if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && prev.dailyUsage) {
                continue;
              }
              dailyCacheState.entries[convId] = parseTranscriptDailyUsage(tp, st);
              dirty = true;
            }
            for (const oldId of Object.keys(dailyCacheState.entries)) {
              if (!seen.has(oldId)) {
                delete dailyCacheState.entries[oldId];
                dirty = true;
              }
            }
          }
        } catch {}
        if (dirty) saveDailyCacheToDisk(cachePath);
      }

      const modelMap = await getFallbackModelLabelMap(false).catch(() => new Map());
      const byDate = new Map();
      const allTime = { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, activeDates: new Set() };

      const getAgg = (dateKey) => {
        let agg = byDate.get(dateKey);
        if (!agg) {
          agg = {
            date: dateKey,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            subagentTokens: 0,
            conversations: 0,
            subagentConversations: 0,
            rounds: 0,
            steps: 0,
            models: new Map()
          };
          byDate.set(dateKey, agg);
        }
        return agg;
      };

      for (const item of Object.values(dailyCacheState.entries)) {
        if (!item || !item.dailyUsage || typeof item.dailyUsage !== 'object') continue;
        for (const [dateKey, b] of Object.entries(item.dailyUsage)) {
          if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
          const inTok = Number(b.inTok) || 0;
          const cacheTok = Number(b.cacheTok) || 0;
          const outTok = Number(b.outTok) || 0;
          const totTok = inTok + cacheTok + outTok;
          const rounds = Number(b.rounds) || 0;
          const steps = Number(b.steps) || 0;
          if (totTok <= 0 && rounds <= 0 && steps <= 0) continue;

          const agg = getAgg(dateKey);
          agg.inputTokens += inTok;
          agg.cacheReadTokens += cacheTok;
          agg.outputTokens += outTok;
          agg.totalTokens += totTok;
          agg.steps += steps;

          if (item.isSubagent) {
            agg.subagentTokens += totTok;
            if (totTok > 0) agg.subagentConversations += 1;
          } else {
            agg.rounds += rounds;
            if (totTok > 0 || rounds > 0) agg.conversations += 1;
          }

          if (b.models && typeof b.models === 'object') {
            for (const [mKey, mTok] of Object.entries(b.models)) {
              const val = Number(mTok) || 0;
              if (!mKey || val <= 0) continue;
              const lbl = modelMap.get(mKey) || modelMap.get(mKey.toLowerCase()) || mKey;
              agg.models.set(lbl, (agg.models.get(lbl) || 0) + val);
            }
          }

          allTime.inputTokens += inTok;
          allTime.cacheReadTokens += cacheTok;
          allTime.outputTokens += outTok;
          allTime.totalTokens += totTok;
          if (totTok > 0) allTime.activeDates.add(dateKey);
        }
      }

      const nowDate = new Date();
      const days = [];
      let rangeInput = 0;
      let rangeCache = 0;
      let rangeOutput = 0;
      let rangeTotal = 0;
      let rangeActiveDays = 0;
      let peakDate = '';
      let peakTokens = 0;

      for (let i = 0; i < nDays; i++) {
        const dt = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - i);
        const dateKey = formatLocalDateKey(dt.getTime());
        const agg = byDate.get(dateKey);
        const inTok = agg ? agg.inputTokens : 0;
        const cacheTok = agg ? agg.cacheReadTokens : 0;
        const outTok = agg ? agg.outputTokens : 0;
        const totTok = agg ? agg.totalTokens : 0;
        const modelsList = agg
          ? [...agg.models.entries()]
              .map(([model, tokens]) => ({ model, tokens }))
              .sort((a, b) => b.tokens - a.tokens)
              .slice(0, 6)
          : [];
        days.push({
          date: dateKey,
          shortDate: dateKey.slice(5),
          weekday: getWeekdayZh(dateKey),
          isToday: i === 0,
          isYesterday: i === 1,
          totalTokens: totTok,
          inputTokens: inTok,
          cacheReadTokens: cacheTok,
          outputTokens: outTok,
          subagentTokens: agg ? agg.subagentTokens : 0,
          cacheHitPct: calcCacheHitPct(inTok, cacheTok),
          conversations: agg ? agg.conversations : 0,
          subagentConversations: agg ? agg.subagentConversations : 0,
          rounds: agg ? agg.rounds : 0,
          steps: agg ? agg.steps : 0,
          topModel: modelsList.length > 0 ? modelsList[0].model : '',
          models: modelsList
        });

        rangeInput += inTok;
        rangeCache += cacheTok;
        rangeOutput += outTok;
        rangeTotal += totTok;
        if (totTok > 0) rangeActiveDays += 1;
        if (totTok > peakTokens) {
          peakTokens = totTok;
          peakDate = dateKey;
        }
      }

      const today = days[0] || null;
      const yesterday = days[1] || null;
      let fallbackYesterday = null;
      if (!yesterday) {
        const yDt = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1);
        const yKey = formatLocalDateKey(yDt.getTime());
        const yAgg = byDate.get(yKey);
        if (yAgg) {
          const yModels = [...yAgg.models.entries()]
            .map(([model, tokens]) => ({ model, tokens }))
            .sort((a, b) => b.tokens - a.tokens)
            .slice(0, 6);
          fallbackYesterday = {
            date: yKey,
            shortDate: yKey.slice(5),
            weekday: getWeekdayZh(yKey),
            isToday: false,
            isYesterday: true,
            totalTokens: yAgg.totalTokens,
            inputTokens: yAgg.inputTokens,
            cacheReadTokens: yAgg.cacheReadTokens,
            outputTokens: yAgg.outputTokens,
            subagentTokens: yAgg.subagentTokens,
            cacheHitPct: calcCacheHitPct(yAgg.inputTokens, yAgg.cacheReadTokens),
            conversations: yAgg.conversations,
            subagentConversations: yAgg.subagentConversations,
            rounds: yAgg.rounds,
            steps: yAgg.steps,
            topModel: yModels.length > 0 ? yModels[0].model : '',
            models: yModels
          };
        }
      }

      return {
        ok: true,
        ts: now,
        fallback: true,
        tzOffsetMin: nowDate.getTimezoneOffset(),
        daysCount: nDays,
        today,
        yesterday: yesterday || fallbackYesterday,
        rangeSummary: {
          days: nDays,
          totalTokens: rangeTotal,
          inputTokens: rangeInput,
          cacheReadTokens: rangeCache,
          outputTokens: rangeOutput,
          cacheHitPct: calcCacheHitPct(rangeInput, rangeCache),
          activeDays: rangeActiveDays,
          avgPerDay: Math.round(rangeTotal / nDays),
          avgPerActiveDay: rangeActiveDays > 0 ? Math.round(rangeTotal / rangeActiveDays) : 0,
          peakDate,
          peakTokens
        },
        allTimeSummary: {
          totalTokens: allTime.totalTokens,
          inputTokens: allTime.inputTokens,
          cacheReadTokens: allTime.cacheReadTokens,
          outputTokens: allTime.outputTokens,
          cacheHitPct: calcCacheHitPct(allTime.inputTokens, allTime.cacheReadTokens),
          activeDays: allTime.activeDates.size
        },
        days
      };
    }

    function scaleTokenBreakdown(rawBreakdown, realInputTokens, realTotalTokens) {
      if (!rawBreakdown || !Array.isArray(rawBreakdown.groups) || rawBreakdown.groups.length === 0) {
        return rawBreakdown || null;
      }
      const estSum = rawBreakdown.groups.reduce((acc, g) => acc + (Number(g && g.numTokens) || 0), 0);
      const estTotal = (Number(rawBreakdown.totalTokens) > 0 ? Number(rawBreakdown.totalTokens) : estSum) || 0;
      const targetTotal = Number(realTotalTokens) > 0 ? Math.round(Number(realTotalTokens)) : 0;
      const targetInput = Number(realInputTokens) > 0 ? Math.round(Number(realInputTokens)) : targetTotal;
      if (!(targetTotal > 0) || !(estTotal > 0)) {
        return rawBreakdown;
      }

      const chatIdx = rawBreakdown.groups.findIndex((g) => (
        g && (g.type === 'TOKEN_TYPE_CHAT_MESSAGES' || /^chat\s*messages?$/i.test(String(g.name || '').trim()))
      ));

      let scaledGroups;
      if (chatIdx >= 0) {
        let nonChatScale = targetInput / estTotal;
        const rawNonChat = rawBreakdown.groups.map((g, idx) => (
          idx === chatIdx ? 0 : Math.max(0, Number(g && g.numTokens) || 0)
        ));
        let scaledNonChat = rawNonChat.map((n, idx) => (idx === chatIdx ? 0 : Math.round(n * nonChatScale)));
        let nonChatSum = scaledNonChat.reduce((acc, n) => acc + n, 0);
        if (nonChatSum > targetTotal && nonChatSum > 0) {
          nonChatScale *= targetTotal / nonChatSum;
          scaledNonChat = rawNonChat.map((n, idx) => (idx === chatIdx ? 0 : Math.round(n * nonChatScale)));
          nonChatSum = scaledNonChat.reduce((acc, n) => acc + n, 0);
        }
        const chatTokens = Math.max(0, targetTotal - nonChatSum);
        scaledGroups = rawBreakdown.groups.map((g, idx) => {
          const rawChildren = Array.isArray(g && g.children) ? g.children : [];
          if (idx === chatIdx) {
            const rawChatNum = Number(g && g.numTokens) || 0;
            const chatChildScale = rawChatNum > 0 ? (chatTokens / rawChatNum) : 0;
            return {
              ...g,
              numTokens: chatTokens,
              children: rawChildren.map((c) => ({ ...c, numTokens: Math.round((Number(c && c.numTokens) || 0) * chatChildScale) }))
            };
          }
          return {
            ...g,
            numTokens: scaledNonChat[idx],
            children: rawChildren.map((c) => ({ ...c, numTokens: Math.round((Number(c && c.numTokens) || 0) * nonChatScale) }))
          };
        });
      } else {
        const allScale = targetTotal / estTotal;
        scaledGroups = rawBreakdown.groups.map((g) => {
          const rawChildren = Array.isArray(g && g.children) ? g.children : [];
          return {
            ...g,
            numTokens: Math.round((Number(g && g.numTokens) || 0) * allScale),
            children: rawChildren.map((c) => ({ ...c, numTokens: Math.round((Number(c && c.numTokens) || 0) * allScale) }))
          };
        });
      }

      return {
        ...rawBreakdown,
        totalTokens: targetTotal,
        estimatedTotalTokens: estTotal,
        scaled: true,
        groups: scaledGroups
      };
    }

    function parseFallbackTranscript(convId) {
      const out = {
        id: convId,
        rounds: 0,
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        activeInputTokens: 0,
        activeCacheReadTokens: 0,
        lastStepInputTokens: 0,
        lastStepCacheReadTokens: 0,
        afterCheckpointHasPlanner: false,
        contextTokens: 0,
        contextInputTokens: 0,
        compactions: 0,
        cacheHitPct: null,
        activeCacheHitPct: null,
        latestCacheHitPct: null,
        cumulativeCacheHitPct: null,
        tokPerSec: 0,
        isThinking: false
      };
      try {
        const brainDir = getActiveRuntimePaths().brainDir;
        const tp = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tp)) return out;
        const st = fs.statSync(tp);
        const raw = fs.readFileSync(tp, 'utf8');
        const lines = raw.split('\n');
        const stepsByIdx = new Map();
        const unindexedSteps = [];
        for (const ln of lines) {
          const s = ln.trim();
          if (!s) continue;
          try {
            const obj = JSON.parse(s);
            if (!obj || typeof obj !== 'object') continue;
            if (typeof obj.step_index === 'number') {
              const prev = stepsByIdx.get(obj.step_index);
              if (prev) {
                stepsByIdx.set(obj.step_index, {
                  ...prev,
                  ...obj,
                  content: (typeof obj.content === 'string' && obj.content.length > 0) ? obj.content : (prev.content || ''),
                  tool_calls: (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) ? obj.tool_calls : (prev.tool_calls || []),
                  input_tokens: (Number(obj.input_tokens) > 0) ? Number(obj.input_tokens) : (Number(prev.input_tokens) || 0),
                  cache_read_tokens: (Number(obj.cache_read_tokens) > 0) ? Number(obj.cache_read_tokens) : (Number(prev.cache_read_tokens) || 0),
                  output_tokens: (Number(obj.output_tokens) > 0) ? Number(obj.output_tokens) : (Number(prev.output_tokens) || 0)
                });
              } else {
                stepsByIdx.set(obj.step_index, obj);
              }
            } else {
              unindexedSteps.push(obj);
            }
          } catch {}
        }
        const steps = [
          ...[...stepsByIdx.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]),
          ...unindexedSteps
        ];
        let lastCheckpointIdx = -1;
        for (let idx = 0; idx < steps.length; idx++) {
          if (steps[idx].type === 'CHECKPOINT') lastCheckpointIdx = idx;
        }
        let lastStepType = '';
        let lastStepStatus = '';
        let lastHasTools = false;
        let baseContextTokens = 0;
        let firstPrompt = '';
        for (let idx = 0; idx < steps.length; idx++) {
          const obj = steps[idx];
          const isActive = idx > lastCheckpointIdx;
          const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : -1;
          if (stepIdx >= 0 && stepIdx + 1 > out.steps) out.steps = stepIdx + 1;
          const t = obj.type || '';
          lastStepType = t;
          lastStepStatus = obj.status || '';
          lastHasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
          if (t === 'USER_INPUT') {
            out.rounds += 1;
            if (!firstPrompt && typeof obj.content === 'string' && obj.content.trim()) {
              firstPrompt = obj.content.trim();
            }
          } else if (t === 'CHECKPOINT') {
            out.compactions += 1;
            const content = typeof obj.content === 'string' ? obj.content : '';
            const truncMatch = /<truncated\s+(\d+)\s+bytes>/i.exec(content);
            const extraBytes = truncMatch ? (parseInt(truncMatch[1], 10) || 0) : 0;
            const summaryTokens = Math.max(500, Math.round((content.length + extraBytes) / 4));
            const baseTok = baseContextTokens > 0 ? baseContextTokens : 21000;
            const estimatedPostCompact = baseTok + summaryTokens;
            out.contextTokens = out.contextTokens > 0
              ? Math.min(out.contextTokens, estimatedPostCompact)
              : estimatedPostCompact;
            out.contextInputTokens = out.contextTokens;
          } else if (t === 'PLANNER_RESPONSE') {
            const i = Number(obj.input_tokens) > 0 ? Number(obj.input_tokens) : 0;
            const c = Number(obj.cache_read_tokens) > 0 ? Number(obj.cache_read_tokens) : 0;
            const o = Number(obj.output_tokens) > 0 ? Number(obj.output_tokens) : 0;
            out.inputTokens += i;
            out.cacheReadTokens += c;
            out.outputTokens += o;
            const inTot = i + c;
            const ctxTot = inTot + o;
            if (isActive) {
              out.activeInputTokens += i;
              out.activeCacheReadTokens += c;
            }
            if (ctxTot > 0) {
              if (!baseContextTokens && inTot > 0) {
                const firstPromptTok = firstPrompt ? Math.round(firstPrompt.length / 4) : 0;
                baseContextTokens = Math.max(4000, inTot - firstPromptTok);
              }
              if (isActive) {
                out.contextInputTokens = inTot;
                out.contextTokens = ctxTot;
                out.lastStepInputTokens = i;
                out.lastStepCacheReadTokens = c;
                if (inTot > 0) out.afterCheckpointHasPlanner = true;
              }
            }
          }
        }
        out.totalTokens = out.inputTokens + out.cacheReadTokens + out.outputTokens;
        const calcHit = (inT, cT) => {
          const d = inT + cT;
          return d > 0 ? Math.min(100, Math.round((cT / d) * 1000) / 10) : null;
        };
        out.cumulativeCacheHitPct = calcHit(out.inputTokens, out.cacheReadTokens);
        out.activeCacheHitPct = calcHit(out.activeInputTokens, out.activeCacheReadTokens);
        out.latestCacheHitPct = calcHit(out.lastStepInputTokens, out.lastStepCacheReadTokens);
        out.cacheHitPct = out.activeCacheHitPct !== null
          ? out.activeCacheHitPct
          : (out.latestCacheHitPct !== null ? out.latestCacheHitPct : out.cumulativeCacheHitPct);
        if (out.rounds === 0 && out.steps > 0) out.rounds = 1;
        out.isThinking =
          Date.now() - st.mtimeMs < 180000 &&
          (lastStepStatus === 'RUNNING' ||
            lastStepType === 'USER_INPUT' ||
            lastStepType === 'GENERIC' ||
            (lastStepType === 'PLANNER_RESPONSE' && lastHasTools));
      } catch {}
      return out;
    }

    let fallbackQuotaCache = { data: null, fetchedAt: 0 };
    let fallbackPlanCache = { data: null, fetchedAt: 0, lastOkAt: 0 };
    let fallbackLastQuotaSig = '';

    function readAccountQuotasMap() {
      try {
        if (!fs.existsSync(ACCOUNT_QUOTAS_PATH)) return {};
        const raw = JSON.parse(fs.readFileSync(ACCOUNT_QUOTAS_PATH, 'utf8'));
        if (raw && raw.version === 1 && raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
          return raw.accounts;
        }
      } catch {}
      return {};
    }

    function writeAccountQuotasMap(map) {
      try {
        fs.mkdirSync(path.dirname(ACCOUNT_QUOTAS_PATH), { recursive: true });
        const tmp = `${ACCOUNT_QUOTAS_PATH}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, accounts: map || {} }, null, 2), 'utf8');
        fs.renameSync(tmp, ACCOUNT_QUOTAS_PATH);
      } catch {}
    }

    function listAccountQuotas() {
      return Object.values(readAccountQuotasMap())
        .filter((a) => a && typeof a.email === 'string' && a.email.trim())
        .sort((a, b) => (Number(b.updatedAtMs) || 0) - (Number(a.updatedAtMs) || 0))
        .slice(0, MAX_REMEMBERED_ACCOUNTS);
    }

    function computeFallbackQuotaSig(quota) {
      const groups = Array.isArray(quota && quota.groups) ? quota.groups : [];
      if (groups.length === 0) return '';
      return groups.map((g) => {
        const bStr = (Array.isArray(g && g.buckets) ? g.buckets : [])
          .map((b) => `${b.windowKind || b.windowLabel || ''}:${typeof b.remainingPct === 'number' ? b.remainingPct : ''}:${Number(b.resetMs || b.resetAtMs) || 0}`)
          .join(',');
        return `${g.key || ''}|${g.label || ''}|${bStr}`;
      }).join(';');
    }

    function recordAccountQuotaSnapshot(planInfo, quota) {
      const email = String((planInfo && planInfo.email) || '').trim().toLowerCase();
      if (!email || !quota || !Array.isArray(quota.groups) || quota.groups.length === 0) return;
      const map = { ...readAccountQuotasMap() };
      map[email] = {
        email,
        userName: String((planInfo && planInfo.userName) || '').trim(),
        planName: String((planInfo && planInfo.planName) || '').trim(),
        updatedAtMs: Date.now(),
        groups: quota.groups.map((g) => ({
          key: String((g && g.key) || ''),
          label: String((g && g.label) || 'Quota'),
          buckets: (Array.isArray(g && g.buckets) ? g.buckets : []).map((b) => ({
            windowKind: String((b && b.windowKind) || ''),
            windowLabel: String((b && b.windowLabel) || ''),
            remainingPct: typeof b.remainingPct === 'number' ? b.remainingPct : null,
            usedPct: typeof b.usedPct === 'number' ? b.usedPct : null,
            resetMs: Number(b.resetMs || b.resetAtMs) || 0
          }))
        }))
      };
      const sorted = Object.values(map)
        .filter((a) => a && typeof a.email === 'string' && a.email.trim())
        .sort((a, b) => (Number(b.updatedAtMs) || 0) - (Number(a.updatedAtMs) || 0))
        .slice(0, MAX_REMEMBERED_ACCOUNTS);
      const pruned = {};
      for (const item of sorted) pruned[item.email] = item;
      writeAccountQuotasMap(pruned);
    }

    function forgetAccountQuotaLocal(email) {
      const key = String(email || '').trim().toLowerCase();
      if (!key) return listAccountQuotas();
      const map = { ...readAccountQuotasMap() };
      if (Object.prototype.hasOwnProperty.call(map, key)) {
        delete map[key];
        writeAccountQuotasMap(map);
      }
      return listAccountQuotas();
    }
    let fallbackModelMapCache = { map: new Map(), fetchedAt: 0 };
    const fallbackMetaCache = new Map();

    async function getFallbackModelLabelMap(forceRefresh = false) {
      const now = Date.now();
      if (!forceRefresh && fallbackModelMapCache.map.size > 0 && now - fallbackModelMapCache.fetchedAt < 300000) {
        return fallbackModelMapCache.map;
      }
      try {
        const mcRes = await callLsFallback('GetCascadeModelConfigData', {});
        const configs = mcRes && Array.isArray(mcRes.clientModelConfigs) ? mcRes.clientModelConfigs : [];
        if (configs.length > 0) {
          const nextMap = new Map();
          for (const cfg of configs) {
            if (!cfg || !cfg.label) continue;
            const label = String(cfg.label).trim();
            const mId = cfg.modelOrAlias && (cfg.modelOrAlias.model || cfg.modelOrAlias.alias);
            if (mId) nextMap.set(String(mId).trim(), label);
            const slug = label.toLowerCase().replace(/\s*\([^)]*\)\s*/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            if (slug && !nextMap.has(slug)) nextMap.set(slug, label);
          }
          fallbackModelMapCache = { map: nextMap, fetchedAt: now };
        }
      } catch {}
      return fallbackModelMapCache.map;
    }

    // --- Project registry & live multi-project waitingSteps scanner ---
    let cachedProjectsRegistry = new Map();
    let cachedProjectsScan = { dirMtimeMs: -1, checkedAt: 0, projectsDir: '' };
    let cachedWaitingScan = { fetchedAt: 0, summaries: null, waitingProjects: [] };

    function extractLabelFromWorkspaceUri(uri) {
      if (!uri || typeof uri !== 'string') return '';
      let p = uri.trim();
      if (!p) return '';
      try {
        if (/^file:\/\//i.test(p)) {
          const u = new URL(p);
          p = decodeURIComponent(u.pathname || '');
          if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
        } else {
          p = decodeURIComponent(p);
        }
      } catch {}
      p = p.replace(/[\\/]+$/, '');
      if (!p) return '';
      const base = path.basename(p);
      return base || p;
    }

    function loadProjectsRegistry() {
      const projectsDir = getActiveRuntimePaths().projectsDir;
      const now = Date.now();
      if (cachedProjectsScan.projectsDir === projectsDir && now - cachedProjectsScan.checkedAt < 2000 && cachedProjectsRegistry.size > 0) {
        return cachedProjectsRegistry;
      }
      if (cachedProjectsScan.projectsDir !== projectsDir) {
        cachedProjectsScan = { dirMtimeMs: -1, checkedAt: 0, projectsDir };
        cachedProjectsRegistry = new Map();
      }
      cachedProjectsScan.checkedAt = now;
      try {
        if (!fs.existsSync(projectsDir)) return cachedProjectsRegistry;
        const dirStat = fs.statSync(projectsDir);
        if (dirStat.mtimeMs === cachedProjectsScan.dirMtimeMs && cachedProjectsRegistry.size > 0) {
          return cachedProjectsRegistry;
        }
        cachedProjectsScan.dirMtimeMs = dirStat.mtimeMs;
        const next = new Map();
        const files = fs.readdirSync(projectsDir);
        for (const f of files) {
          if (!f.toLowerCase().endsWith('.json')) continue;
          const projId = f.slice(0, -5).toLowerCase();
          if (!UUID_RE.test(projId)) continue;
          const raw = readJsonSafe(path.join(projectsDir, f));
          if (!raw || typeof raw !== 'object') continue;
          let fallbackLabel = '';
          const resources = raw.projectResources && Array.isArray(raw.projectResources.resources)
            ? raw.projectResources.resources
            : [];
          for (const r of resources) {
            if (!r || typeof r !== 'object') continue;
            fallbackLabel = extractLabelFromWorkspaceUri(r.folderUri || (r.gitFolder && r.gitFolder.folderUri) || '');
            if (fallbackLabel) break;
          }
          const name = (typeof raw.name === 'string' && raw.name.trim()) || fallbackLabel || '';
          next.set(projId, { id: projId, name });
        }
        cachedProjectsRegistry = next;
      } catch {}
      return cachedProjectsRegistry;
    }

    function collectTrajectoryWorkspaceUris(summary) {
      const uris = [];
      if (!summary || typeof summary !== 'object') return uris;
      if (Array.isArray(summary.workspaces)) {
        for (const w of summary.workspaces) {
          if (w && typeof w.workspaceFolderAbsoluteUri === 'string') uris.push(w.workspaceFolderAbsoluteUri);
        }
      }
      const tm = summary.trajectoryMetadata;
      if (tm && typeof tm === 'object') {
        if (Array.isArray(tm.workspaceUris)) {
          for (const u of tm.workspaceUris) {
            if (typeof u === 'string') uris.push(u);
          }
        }
        if (Array.isArray(tm.workspaces)) {
          for (const w of tm.workspaces) {
            if (w && typeof w.workspaceFolderAbsoluteUri === 'string') uris.push(w.workspaceFolderAbsoluteUri);
          }
        }
      }
      return uris;
    }

    function resolveProjectName(projectId, workspaceUris, fallbackTitle) {
      const cleanProj = typeof projectId === 'string' ? projectId.trim().toLowerCase() : '';
      if (cleanProj) {
        const reg = loadProjectsRegistry();
        const hit = reg.get(cleanProj);
        if (hit && hit.name) return hit.name;
      }
      if (Array.isArray(workspaceUris)) {
        for (const u of workspaceUris) {
          const lbl = extractLabelFromWorkspaceUri(u);
          if (lbl) return lbl;
        }
      }
      const fb = typeof fallbackTitle === 'string' ? fallbackTitle.trim() : '';
      return fb || '当前项目';
    }

    function classifyWaitingStep(ws) {
      const stepObj = (ws && ws.step && typeof ws.step === 'object') ? ws.step : {};
      if (stepObj.case === 'askQuestion' || stepObj.askQuestion) {
        return { kind: 'question', label: '提问等待主人回答' };
      }
      if (stepObj.case === 'runCommand' || stepObj.runCommand) {
        return { kind: 'command', label: '终端命令待确认' };
      }
      if (stepObj.case === 'openBrowserUrl' || stepObj.openBrowserUrl) {
        return { kind: 'browser', label: '打开网页待确认' };
      }
      const ri =
        stepObj.requestedInteraction ||
        (stepObj.value && stepObj.value.requestedInteraction) ||
        (ws && ws.requestedInteraction);
      const inter = (ri && ri.interaction) || ri;
      if (inter && (inter.case === 'permission' || inter.permission)) {
        return { kind: 'permission', label: '权限请求待确认' };
      }
      if (ri || stepObj.case === 'requestedInteraction') {
        return { kind: 'review', label: '审查需求待确认' };
      }
      return { kind: 'review', label: '审查需求待确认' };
    }

    async function fetchLiveWaitingProjects(forceRefresh = false) {
      const now = Date.now();
      if (!forceRefresh && cachedWaitingScan.summaries && now - cachedWaitingScan.fetchedAt < 1200) {
        return { summaries: cachedWaitingScan.summaries, waitingProjects: cachedWaitingScan.waitingProjects };
      }
      const trajRes = await callLsFallback('GetAllCascadeTrajectories', { excludeSubtrajectories: true });
      const summaries = trajRes && trajRes.trajectorySummaries && typeof trajRes.trajectorySummaries === 'object'
        ? trajRes.trajectorySummaries
        : null;
      if (!summaries) {
        return { summaries: cachedWaitingScan.summaries || null, waitingProjects: [] };
      }

      const waitingProjects = [];
      for (const [rawId, summary] of Object.entries(summaries)) {
        const cleanId = String(rawId || '').trim().toLowerCase();
        if (!UUID_RE.test(cleanId) || !summary || typeof summary !== 'object') continue;
        if (summary.killed || summary.latestExecutorTerminationReason === 'EXECUTOR_TERMINATION_REASON_USER_CANCELED') {
          continue;
        }
        const st = String(summary.status || '');
        const activeStatus =
          st === 'CASCADE_RUN_STATUS_RUNNING' ||
          st === 'CASCADE_RUN_STATUS_BUSY' ||
          Boolean(summary.hasActiveChildren);
        if (!activeStatus || !Array.isArray(summary.waitingSteps) || summary.waitingSteps.length === 0) {
          continue;
        }
        const ws0 = summary.waitingSteps[0] || {};
        const stepIndex = Number.isFinite(Number(ws0.stepIndex)) ? Number(ws0.stepIndex) : 0;
        const { kind, label } = classifyWaitingStep(ws0);
        const tm = summary.trajectoryMetadata && typeof summary.trajectoryMetadata === 'object'
          ? summary.trajectoryMetadata
          : {};
        const projectId = typeof tm.projectId === 'string' && UUID_RE.test(tm.projectId.trim())
          ? tm.projectId.trim().toLowerCase()
          : '';
        const wsUris = collectTrajectoryWorkspaceUris(summary);
        const convTitle = (
          (summary.annotations && typeof summary.annotations.title === 'string' && summary.annotations.title.trim()) ||
          (typeof summary.summary === 'string' && summary.summary.trim()) ||
          ''
        );
        const projectName = resolveProjectName(projectId, wsUris, convTitle);
        const updatedAtMs = summary.lastModifiedTime ? (Date.parse(summary.lastModifiedTime) || now) : now;
        waitingProjects.push({
          key: `${cleanId}:${stepIndex}`,
          convId: cleanId,
          projectId,
          projectName,
          convTitle,
          kind,
          label,
          stepIndex,
          updatedAtMs
        });
      }
      waitingProjects.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
      cachedWaitingScan = { fetchedAt: now, summaries, waitingProjects };
      return { summaries, waitingProjects };
    }

    async function getFallbackSummary(reqConvId, forceRefresh) {
      const now = Date.now();
      const convId = (reqConvId && UUID_RE.test(String(reqConvId).trim())) ? String(reqConvId).trim().toLowerCase() : '';
      const liveScan = await fetchLiveWaitingProjects(Boolean(forceRefresh));
      const summaries = liveScan.summaries || {};
      const waitingProjects = Array.isArray(liveScan.waitingProjects) ? liveScan.waitingProjects : [];

      if (forceRefresh || now - fallbackQuotaCache.fetchedAt > 20000 || !fallbackQuotaCache.data) {
        const qRes = await callLsFallback('RetrieveUserQuotaSummary', { metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } });
        const rawGroups = qRes && qRes.response && Array.isArray(qRes.response.groups) ? qRes.response.groups : [];
        if (rawGroups.length > 0) {
          const groups = rawGroups.map((g) => {
            const buckets = (g.buckets || []).map((b) => {
              const rem = typeof b.remainingFraction === 'number' ? Math.max(0, Math.min(1, b.remainingFraction)) : 0;
              const resetMs = b.resetTime ? Date.parse(b.resetTime) || 0 : 0;
              return {
                bucketId: b.bucketId || '',
                windowKind: b.window || 'other',
                windowLabel: b.window === '5h' ? '5-hour' : (b.window === 'weekly' ? 'Weekly' : (b.displayName || 'Quota')),
                remainingPct: Math.round(rem * 1000) / 10,
                usedPct: Math.round((1 - rem) * 1000) / 10,
                resetMs,
                resetAtIso: b.resetTime || '',
                resetAtMs: resetMs
              };
            });
            return {
              key: (g.displayName || '').toLowerCase().includes('claude') ? 'claude' : ((g.displayName || '').toLowerCase().includes('argon') ? 'argon' : 'gemini'),
              label: g.displayName || 'Quota',
              description: g.description || '',
              buckets
            };
          });
          fallbackQuotaCache = { data: { source: 'quota_summary', groups, fetchedAtMs: now }, fetchedAt: now };
        }
      }

      const nextQuotaSig = computeFallbackQuotaSig(fallbackQuotaCache.data);
      const quotaSigChanged = Boolean(nextQuotaSig && nextQuotaSig !== fallbackLastQuotaSig);
      const needPlanRefresh = Boolean(
        forceRefresh ||
        quotaSigChanged ||
        !(fallbackPlanCache.data && fallbackPlanCache.data.email) ||
        now - (fallbackPlanCache.lastOkAt || 0) > 10000
      );
      if (needPlanRefresh || now - fallbackPlanCache.fetchedAt > 120000 || !fallbackPlanCache.data) {
        const usRes = await callLsFallback('GetUserStatus', { metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } });
        const us = usRes && usRes.userStatus;
        if (us) {
          fallbackPlanCache = {
            data: {
              planName: (us.planStatus && us.planStatus.planInfo && us.planStatus.planInfo.planName) || '',
              email: us.email || '',
              userName: us.name || ''
            },
            fetchedAt: now,
            lastOkAt: us.email ? now : (fallbackPlanCache.lastOkAt || 0)
          };
        }
      }
      if (
        fallbackQuotaCache.data &&
        fallbackPlanCache.data &&
        fallbackPlanCache.data.email &&
        now - (fallbackPlanCache.lastOkAt || 0) <= 15000
      ) {
        recordAccountQuotaSnapshot(fallbackPlanCache.data, fallbackQuotaCache.data);
        fallbackLastQuotaSig = nextQuotaSig;
      }

      let conv = null;
      if (convId) {
        const parsed = parseFallbackTranscript(convId);
        const traj = summaries[convId] || null;
        if (traj) {
          if (Number(traj.stepCount) > parsed.steps) parsed.steps = Number(traj.stepCount);
          if (traj.status === 'CASCADE_RUN_STATUS_RUNNING') parsed.isThinking = true;
          else if (traj.status === 'CASCADE_RUN_STATUS_IDLE') parsed.isThinking = false;
        }
        const gmCached = fallbackMetaCache.get(convId);
        let gm = gmCached && (now - gmCached.ts < 3000) && gmCached.steps === parsed.steps ? gmCached.data : null;
        if (!gm) {
          const [gmRes, modelMap] = await Promise.all([
            callLsFallback('GetCascadeTrajectoryGeneratorMetadata', {
              cascadeId: convId,
              generatorMetadataOffset: 0,
              includeMessages: false
            }),
            getFallbackModelLabelMap(Boolean(forceRefresh))
          ]);
          const list = gmRes && Array.isArray(gmRes.generatorMetadata) ? gmRes.generatorMetadata : [];
          let maxContextTokens = 0;
          let estimatedTokensUsed = 0;
          let latestUsageInputTokens = 0;
          let latestUsageContextTokens = 0;
          let latestUsageCacheRead = 0;
          let latestUsageCacheDenom = 0;
          let recentCacheReadSum = 0;
          let recentCacheDenomSum = 0;
          let recentUsageCount = 0;
          let latestModelKey = '';
          let lastStepTokPerSec = 0;
          let lastStepStreamMs = 0;
          let lastStepOutTok = 0;
          let lastStepTtftMs = 0;
          let lastStepEffectiveTokPerSec = 0;
          let sameModelOutSum = 0;
          let sameModelStreamMsSum = 0;
          let chatModelsSeen = 0;
          let modelLabel = '';
          let ttftMs = 0;
          const speedSamples = [];
          const fallbackSamples = [];
          let tokenBreakdown = null;
          for (let i = list.length - 1; i >= 0; i--) {
            const item = list[i];
            const cm = item && item.chatModel;
            if (!cm) continue;
            chatModelsSeen++;
            const mEnum = (item.plannerConfig && item.plannerConfig.requestedModel && (item.plannerConfig.requestedModel.model || item.plannerConfig.requestedModel.alias)) || cm.model || '';
            const rawLbl = cm.modelDisplayName || (item.plannerConfig && item.plannerConfig.modelName) || cm.responseModel || '';
            if (!modelLabel) {
              modelLabel = (mEnum && modelMap.get(String(mEnum))) || (rawLbl && modelMap.get(String(rawLbl).toLowerCase())) || rawLbl || mEnum || '';
            }
            const cwm = cm.chatStartMetadata && cm.chatStartMetadata.contextWindowMetadata;
            if (cwm) {
              if (!maxContextTokens && Number(cwm.maxContextTokens) > 0) maxContextTokens = Number(cwm.maxContextTokens);
              if (!estimatedTokensUsed && Number(cwm.estimatedTokensUsed) > 0) estimatedTokensUsed = Number(cwm.estimatedTokensUsed);
              if (!tokenBreakdown && cwm.tokenBreakdown && Array.isArray(cwm.tokenBreakdown.groups)) {
                tokenBreakdown = {
                  totalTokens: Number(cwm.tokenBreakdown.totalTokens) || estimatedTokensUsed,
                  groups: cwm.tokenBreakdown.groups.map((g) => ({
                    name: g.name || '',
                    type: g.type || '',
                    numTokens: Number(g.numTokens) || 0,
                    children: Array.isArray(g.children)
                      ? g.children.slice(0, 12).map((c) => ({ name: c.name || '', numTokens: Number(c.numTokens) || 0 }))
                      : []
                  }))
                };
              }
            }
            const sm = parseDurationMs(cm.streamingDuration);
            const curTtft = parseDurationMs(cm.timeToFirstToken);
            if (!ttftMs && curTtft > 0) ttftMs = curTtft;
            const usage = cm.usage || {};
            const uIn = Number(usage.inputTokens) || 0;
            const uCacheRead = Number(usage.cacheReadTokens) || 0;
            const uCacheWrite = Number(usage.cacheWriteTokens) || 0;
            const respOut = Number(usage.responseOutputTokens) || 0;
            const thinkOut = Number(usage.thinkingOutputTokens) || 0;
            const rawOut = Number(usage.outputTokens) || 0;
            const totalOut = Math.max(rawOut, respOut + thinkOut);
            const uPromptIn = uIn + uCacheRead + uCacheWrite;
            const uCtxTot = uPromptIn + totalOut;
            const itemModelKey = String(cm.model || mEnum || rawLbl || '');

            if (uPromptIn > 0 && (cwm || uPromptIn >= 1000)) {
              if (!latestUsageContextTokens) {
                latestUsageInputTokens = uPromptIn;
                latestUsageContextTokens = uCtxTot;
                latestUsageCacheRead = uCacheRead;
                latestUsageCacheDenom = uPromptIn;
              }
              if (recentUsageCount < 10) {
                recentCacheReadSum += uCacheRead;
                recentCacheDenomSum += uPromptIn;
                recentUsageCount++;
              }
            }
            if (!latestModelKey && itemModelKey && (uPromptIn > 0 || totalOut > 0)) {
              latestModelKey = itemModelKey;
            }
            if (sm >= 250 && totalOut >= 15) {
              const spd = Math.round((totalOut / (sm / 1000)) * 10) / 10;
              if (spd > 0 && spd <= 1500) {
                if (!lastStepTokPerSec) {
                  lastStepTokPerSec = spd;
                  lastStepStreamMs = sm;
                  lastStepOutTok = totalOut;
                  lastStepTtftMs = curTtft;
                  lastStepEffectiveTokPerSec = (curTtft + sm) > 0
                    ? Math.round((totalOut / ((curTtft + sm) / 1000)) * 10) / 10
                    : spd;
                }
                if (sm >= 300 && totalOut >= 20) {
                  if (!latestModelKey || !itemModelKey || itemModelKey === latestModelKey) {
                    if (speedSamples.length < 3) {
                      speedSamples.push(spd);
                      sameModelOutSum += totalOut;
                      sameModelStreamMsSum += sm;
                    }
                  } else if (fallbackSamples.length < 3) {
                    fallbackSamples.push(spd);
                  }
                }
              }
            }
            if (chatModelsSeen >= 12 && maxContextTokens > 0 && latestUsageContextTokens > 0 && speedSamples.length >= 3 && modelLabel) break;
          }
          const calcSpeedMedian = (arr) => {
            if (!arr || arr.length === 0) return 0;
            const sorted = [...arr].sort((a, b) => a - b);
            const mid = Math.floor(sorted.length / 2);
            const raw = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
            return Math.round(raw * 10) / 10;
          };
          const weightedSameModel = sameModelStreamMsSum > 0
            ? Math.round((sameModelOutSum / (sameModelStreamMsSum / 1000)) * 10) / 10
            : 0;
          const medianFallback = calcSpeedMedian(speedSamples.length > 0 ? speedSamples : fallbackSamples);
          const tokPerSec = (lastStepStreamMs >= 1000 && lastStepOutTok >= 80 && lastStepTokPerSec > 0)
            ? lastStepTokPerSec
            : (weightedSameModel || lastStepTokPerSec || medianFallback || 0);
          const latestCacheHitPct = latestUsageCacheDenom > 0
            ? Math.min(100, Math.round((latestUsageCacheRead / latestUsageCacheDenom) * 1000) / 10)
            : null;
          const recentCacheHitPct = recentCacheDenomSum > 0
            ? Math.min(100, Math.round((recentCacheReadSum / recentCacheDenomSum) * 1000) / 10)
            : null;
          gm = {
            maxContextTokens,
            estimatedTokensUsed,
            latestUsageContextTokens,
            latestUsageInputTokens,
            latestCacheHitPct,
            recentCacheHitPct,
            modelLabel,
            ttftMs: lastStepTtftMs || ttftMs,
            tokPerSec,
            effectiveTokPerSec: lastStepEffectiveTokPerSec,
            tokenBreakdown
          };
          fallbackMetaCache.set(convId, { ts: now, steps: parsed.steps, data: gm });
        }

        const isPostCompactNoPlanner = parsed.compactions > 0 && !parsed.afterCheckpointHasPlanner;
        const ctxTok = isPostCompactNoPlanner
          ? parsed.contextTokens
          : ((gm.latestUsageContextTokens > 0 && (parsed.contextTokens === 0 || gm.latestUsageContextTokens > parsed.contextTokens))
              ? gm.latestUsageContextTokens
              : (parsed.contextTokens > 0 ? parsed.contextTokens : (gm.estimatedTokensUsed || 0)));
        const ctxInTok = isPostCompactNoPlanner
          ? parsed.contextInputTokens
          : ((gm.latestUsageContextTokens > 0 && (parsed.contextTokens === 0 || gm.latestUsageContextTokens > parsed.contextTokens))
              ? (gm.latestUsageInputTokens || parsed.contextInputTokens)
              : parsed.contextInputTokens);
        const activeHit = parsed.activeCacheHitPct !== null ? parsed.activeCacheHitPct : gm.recentCacheHitPct;
        const latestHit = gm.latestCacheHitPct !== null && gm.latestCacheHitPct !== undefined ? gm.latestCacheHitPct : parsed.latestCacheHitPct;
        const cumHit = parsed.cumulativeCacheHitPct;
        const primaryHit = activeHit !== null && activeHit !== undefined ? activeHit : (latestHit !== null && latestHit !== undefined ? latestHit : cumHit);
        const ctxMax = gm.maxContextTokens || 0;
        const zeroConvPct = (parsed.steps === 0 && ctxTok === 0) ? 0 : null;
        const waitHit = waitingProjects.find((w) => w.convId === convId) || null;
        const trajMeta = traj && traj.trajectoryMetadata && typeof traj.trajectoryMetadata === 'object' ? traj.trajectoryMetadata : {};
        const projId = typeof trajMeta.projectId === 'string' ? trajMeta.projectId.trim().toLowerCase() : '';
        const wsUris = collectTrajectoryWorkspaceUris(traj);
        const convTitle = (traj && ((traj.annotations && traj.annotations.title) || traj.summary)) || (parsed.steps > 0 ? `对话 ${convId.slice(0, 8)}` : '新对话');
        const projectName = (waitHit && waitHit.projectName) || ((projId || wsUris.length > 0) ? resolveProjectName(projId, wsUris, convTitle) : '');
        conv = {
          id: convId,
          title: convTitle,
          projectName,
          isThinking: waitHit ? false : parsed.isThinking,
          waitState: waitHit ? waitHit.kind : '',
          waitToolName: '',
          modelLabel: gm.modelLabel || '',
          rounds: parsed.rounds,
          steps: parsed.steps,
          tokPerSec: gm.tokPerSec || parsed.tokPerSec || 0,
          effectiveTokPerSec: gm.effectiveTokPerSec || 0,
          ttftMs: gm.ttftMs || 0,
          totalTokens: parsed.totalTokens,
          inputTokens: parsed.inputTokens,
          cacheReadTokens: parsed.cacheReadTokens,
          outputTokens: parsed.outputTokens,
          cacheHitPct: primaryHit,
          activeCacheHitPct: activeHit,
          latestCacheHitPct: latestHit,
          cumulativeCacheHitPct: cumHit,
          contextTokens: ctxTok,
          contextMaxTokens: ctxMax,
          contextPct: ctxMax > 0 ? Math.min(100, Math.round((ctxTok / ctxMax) * 1000) / 10) : zeroConvPct,
          contextSource: ctxMax > 0 ? 'server' : 'observed',
          compactions: parsed.compactions,
          pollution: {
            id: parsed.compactions >= 10 ? 'polluted' : (parsed.compactions >= 6 ? 'heavy' : (parsed.compactions >= 3 ? 'warm' : 'fresh')),
            label: parsed.compactions >= 10 ? 'Polluted' : (parsed.compactions >= 6 ? 'Heavy' : (parsed.compactions >= 3 ? 'Warm' : 'Fresh'))
          },
          tokenBreakdown: gm.tokenBreakdown
            ? scaleTokenBreakdown(gm.tokenBreakdown, ctxInTok || 0, ctxTok)
            : null
        };
      }

      return {
        ok: true,
        ts: now,
        fallback: true,
        conv,
        waitingProjects,
        quota: fallbackQuotaCache.data,
        plan: fallbackPlanCache.data || { planName: '' },
        accountQuotas: listAccountQuotas()
      };
    }

    ipcMain.handle('neko-hud:get-boot', async () => {
      const prefs = loadPrefs();
      const assets = loadBootAssets(prefs);
      return {
        ok: true,
        prefs,
        frames: assets.frames,
        defaultFrames: assets.defaultFrames,
        builtinSkins: assets.builtinSkins,
        sounds: assets.sounds,
        customAudio: assets.customAudio,
        customSounds: assets.customSounds,
        sidecarInfo: findSidecarServerInfo()
      };
    });

    ipcMain.handle('neko-hud:save-prefs', async (_event, patch) => {
      return savePrefs(patch);
    });

    ipcMain.handle('neko-hud:record-turn-quota', async (_event, entry) => {
      try {
        if (!entry || typeof entry !== 'object') return { ok: false };
        const convId = String(entry.convId || '').trim().toLowerCase();
        if (!convId) return { ok: false };
        const targetLogPath = getActiveRuntimePaths().promptQuotaLogPath;
        let list = [];
        try {
          if (fs.existsSync(targetLogPath)) {
            const raw = JSON.parse(fs.readFileSync(targetLogPath, 'utf8'));
            if (Array.isArray(raw)) list = raw;
          }
        } catch {}
        const nowAt = Number(entry.at) || Date.now();
        const dup = list.some((r) => r && String(r.convId || '').toLowerCase() === convId && Math.abs((Number(r.at) || 0) - nowAt) < 15000);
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
          fs.mkdirSync(path.dirname(targetLogPath), { recursive: true });
          fs.writeFileSync(targetLogPath, JSON.stringify(list), 'utf8');
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

    async function showOpenDialogSafe(event, options) {
      const dialog = electron && electron.dialog;
      if (!dialog || typeof dialog.showOpenDialog !== 'function') {
        throw new Error('Dialog unavailable');
      }
      const BrowserWindow = electron && electron.BrowserWindow;
      let win = null;
      try {
        if (BrowserWindow && typeof BrowserWindow.fromWebContents === 'function' && event && event.sender) {
          win = BrowserWindow.fromWebContents(event.sender) || null;
        }
        if (!win && BrowserWindow && typeof BrowserWindow.getFocusedWindow === 'function') {
          win = BrowserWindow.getFocusedWindow() || null;
        }
        if (win && typeof win.isDestroyed === 'function' && win.isDestroyed()) {
          win = null;
        }
      } catch {
        win = null;
      }
      return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
    }

    let _cachedWcvMods = null;

    function getAntigravityWcvModules() {
      if (_cachedWcvMods) return _cachedWcvMods;
      const utilsMod = tryRequireDistMod('utils');
      const registryMod = tryRequireDistMod('wcvBrowserRegistry');
      const zOrderMod = tryRequireDistMod('wcvZOrderController');
      const result = { utils: utilsMod, wcvBrowserRegistry: registryMod, wcvZOrderController: zOrderMod };
      if (utilsMod || registryMod || zOrderMod) {
        _cachedWcvMods = result;
      }
      return result;
    }

    function resolveSenderHubWindow(event) {
      const mods = getAntigravityWcvModules();
      const utilsMod = mods && mods.utils;
      const BrowserWindow = electron && electron.BrowserWindow;
      const BaseWindow = electron && electron.BaseWindow;
      let win = null;
      try {
        if (utilsMod && typeof utilsMod.resolveHubWindowFromWebContents === 'function' && event && event.sender) {
          win = utilsMod.resolveHubWindowFromWebContents(event.sender) || null;
        }
        if (!win && BrowserWindow && typeof BrowserWindow.fromWebContents === 'function' && event && event.sender) {
          win = BrowserWindow.fromWebContents(event.sender) || null;
        }
        if (!win && utilsMod && typeof utilsMod.getFocusedHubWindow === 'function') {
          win = utilsMod.getFocusedHubWindow() || null;
        }
        if (!win && BaseWindow && typeof BaseWindow.getFocusedWindow === 'function') {
          win = BaseWindow.getFocusedWindow() || null;
        }
        if (!win && BrowserWindow && typeof BrowserWindow.getFocusedWindow === 'function') {
          win = BrowserWindow.getFocusedWindow() || null;
        }
        if (!win && BaseWindow && typeof BaseWindow.getAllWindows === 'function' && event && event.sender) {
          const allWins = BaseWindow.getAllWindows() || [];
          for (const w of allWins) {
            if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) continue;
            if (w.webContents === event.sender) {
              win = w;
              break;
            }
            const kids = w.contentView && Array.isArray(w.contentView.children) ? w.contentView.children : [];
            if (kids.some((c) => c && c.webContents === event.sender)) {
              win = w;
              break;
            }
          }
        }
        if (win && typeof win.isDestroyed === 'function' && win.isDestroyed()) {
          win = null;
        }
      } catch {
        win = null;
      }
      return win;
    }

    function normalizeRectDip(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const x = Number(raw.x);
      const y = Number(raw.y);
      const width = Number(raw.width);
      const height = Number(raw.height);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
      if (width <= 0 || height <= 0) return null;
      return { x, y, width, height };
    }

    ipcMain.handle('neko-hud:get-side-pane-bounds', async (event) => {
      const empty = { active: false, left: 0, rightInset: 0, top: 0, bottom: 0, rects: [] };
      const win = resolveSenderHubWindow(event);
      if (!win) return empty;
      const mods = getAntigravityWcvModules();
      const utilsMod = mods && mods.utils;
      const registry = mods && mods.wcvBrowserRegistry && mods.wcvBrowserRegistry.wcvBrowserRegistry;

      let cw = 0;
      let ch = 0;
      try {
        if (typeof win.getContentSize === 'function') {
          const sz = win.getContentSize();
          if (Array.isArray(sz) && sz.length >= 2) {
            cw = Number(sz[0]) || 0;
            ch = Number(sz[1]) || 0;
          }
        }
        if ((!cw || !ch) && typeof win.getBounds === 'function') {
          const wb = win.getBounds();
          cw = Number(wb && wb.width) || cw;
          ch = Number(wb && wb.height) || ch;
        }
      } catch {}
      if (!cw || !ch) return empty;

      let zoom = 1;
      try {
        const rawZoom = event && event.sender && typeof event.sender.getZoomFactor === 'function'
          ? Number(event.sender.getZoomFactor())
          : 1;
        if (Number.isFinite(rawZoom) && rawZoom > 0) {
          zoom = Math.max(0.25, Math.min(4, rawZoom));
        }
      } catch {
        zoom = 1;
      }

      const cssVw = cw / zoom;
      const cssVh = ch / zoom;
      const dipRects = [];
      const seenViews = new Set();

      const pushGuestBounds = (rawBounds, viewRef) => {
        if (viewRef) {
          if (seenViews.has(viewRef)) return;
          seenViews.add(viewRef);
        }
        const b = normalizeRectDip(rawBounds);
        if (b) dipRects.push(b);
      };

      const clipView = (() => {
        try {
          return utilsMod && typeof utilsMod.getHubClipView === 'function' ? utilsMod.getHubClipView(win) : null;
        } catch {
          return null;
        }
      })();

      if (registry) {
        try {
          if (clipView && typeof clipView.getVisible === 'function' && clipView.getVisible() === false) {
            return { active: false, left: Math.round(cssVw), rightInset: 0, top: 0, bottom: 0, rects: [] };
          }
          if (typeof registry.getVisibleEntryForWindow === 'function') {
            const active = registry.getVisibleEntryForWindow(win);
            if (active && !active.htmlFullscreen && active.shownInVisibleClip !== false) {
              pushGuestBounds(active.boundsDip, active.view || active);
            }
          } else if (typeof registry.getEntriesForWindow === 'function') {
            const entries = registry.getEntriesForWindow(win) || [];
            for (const entry of entries) {
              if (!entry || !entry.visible || entry.htmlFullscreen || entry.shownInVisibleClip === false) continue;
              const rawB = entry.boundsDip || entry.appliedBoundsDip;
              pushGuestBounds(rawB, entry.view || entry);
            }
          }
        } catch {}
      } else if (utilsMod) {
        try {
          const hubView = typeof utilsMod.getHubView === 'function' ? utilsMod.getHubView(win) : null;
          const curtainView = typeof utilsMod.getHubCurtainView === 'function' ? utilsMod.getHubCurtainView(win) : null;
          const catcherView = typeof utilsMod.getHubCatcherView === 'function' ? utilsMod.getHubCatcherView(win) : null;
          const excluded = new Set([hubView, curtainView, catcherView, clipView].filter(Boolean));

          const kids = win.contentView && Array.isArray(win.contentView.children) ? win.contentView.children : [];
          for (const child of kids) {
            if (!child || excluded.has(child) || seenViews.has(child)) continue;
            try {
              if (typeof child.getVisible === 'function' && child.getVisible() === false) continue;
              if (typeof child.getBounds === 'function') {
                pushGuestBounds(child.getBounds(), child);
              }
            } catch {}
          }
        } catch {}
      }

      const minHeight = Math.max(180, cssVh * 0.35);
      const rects = [];
      for (const b of dipRects) {
        const left = b.x / zoom;
        const top = b.y / zoom;
        const width = b.width / zoom;
        const height = b.height / zoom;
        const right = left + width;
        if (width >= 160 && height >= minHeight && left >= 180 && right >= cssVw - 64 && width <= cssVw - 180) {
          rects.push({
            left: Math.round(left),
            top: Math.round(top),
            width: Math.round(width),
            height: Math.round(height)
          });
        }
      }

      if (rects.length === 0) {
        return { active: false, left: Math.round(cssVw), rightInset: 0, top: 0, bottom: 0, rects: [] };
      }

      const minLeft = Math.min(...rects.map((r) => r.left));
      const minTop = Math.min(...rects.map((r) => r.top));
      const maxBottom = Math.max(...rects.map((r) => r.top + r.height));
      return {
        active: true,
        left: Math.round(minLeft),
        rightInset: Math.max(0, Math.round(cssVw - minLeft)),
        top: Math.round(minTop),
        bottom: Math.round(maxBottom),
        rects
      };
    });

    const nekoOverlayWindows = new WeakMap();
    const nekoOverlayCleanupSenders = new WeakSet();

    ipcMain.handle('neko-hud:set-overlay-active', async (event, active) => {
      const win = resolveSenderHubWindow(event);
      if (!win) return { ok: false, changed: false, active: false };
      const mods = getAntigravityWcvModules();
      const controller = mods && mods.wcvZOrderController && mods.wcvZOrderController.wcvZOrderController;
      if (!controller || typeof controller.setPortalOverlayOpen !== 'function') {
        return { ok: false, changed: false, active: Boolean(active) };
      }
      const next = Boolean(active);
      const prev = Boolean(nekoOverlayWindows.get(win));
      if (prev === next) {
        return { ok: true, changed: false, active: next };
      }
      nekoOverlayWindows.set(win, next);
      try {
        controller.setPortalOverlayOpen(win, next);
      } catch {
        return { ok: false, changed: false, active: prev };
      }
      if (next && event && event.sender && typeof event.sender.once === 'function' && !nekoOverlayCleanupSenders.has(event.sender)) {
        nekoOverlayCleanupSenders.add(event.sender);
        event.sender.once('destroyed', () => {
          try {
            if (nekoOverlayWindows.get(win)) {
              nekoOverlayWindows.set(win, false);
              if (!(typeof win.isDestroyed === 'function' && win.isDestroyed())) {
                controller.setPortalOverlayOpen(win, false);
              }
            }
          } catch {}
        });
      }
      return { ok: true, changed: true, active: next };
    });

    ipcMain.handle('neko-hud:pick-audio', async (event, slot) => {
      try {
        const key = CUSTOM_SOUND_SLOTS.includes(slot) ? slot : 'release';
        const labelMap = {
          press: '点下音效',
          release: '松开音效',
          complete: '完成提示音',
          review: '审核提醒音'
        };
        const res = await showOpenDialogSafe(event, {
          title: `选择自定义${labelMap[key] || '音效'}文件`,
          filters: [
            { name: '音频文件', extensions: ['wav', 'mp3', 'ogg', 'm4a', 'aac', 'flac', 'webm'] }
          ],
          properties: ['openFile']
        });
        if (!res || res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
          return { ok: false, canceled: true };
        }
        const srcPath = res.filePaths[0];
        const ext = path.extname(srcPath).toLowerCase();
        const mime = AUDIO_MIME_MAP[ext];
        if (!mime) return { ok: false, error: '不支持的音频格式' };
        const st = fs.statSync(srcPath);
        if (!st.isFile() || st.size <= 0 || st.size > 8 * 1024 * 1024) {
          return { ok: false, error: '音频文件为空或超过 8MB 限制' };
        }
        fs.mkdirSync(CUSTOM_SOUNDS_DIR, { recursive: true });
        for (const existingExt of Object.keys(AUDIO_MIME_MAP)) {
          const oldFile = path.join(CUSTOM_SOUNDS_DIR, `${key}${existingExt}`);
          if (fs.existsSync(oldFile)) {
            try { fs.rmSync(oldFile, { force: true }); } catch {}
          }
        }
        const destPath = path.join(CUSTOM_SOUNDS_DIR, `${key}${ext}`);
        fs.copyFileSync(srcPath, destPath);
        const b64 = readBase64Asset(destPath, 8 * 1024 * 1024);
        if (!b64) return { ok: false, error: '读取自定义音频失败' };

        const current = loadPrefs();
        const nextCustomSounds = { ...(current.customSounds || {}), [key]: destPath };
        const nextCustomSoundNames = { ...(current.customSoundNames || {}), [key]: path.basename(srcPath) };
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
        const prefs = savePrefs(patch);
        const assets = loadBootAssets(prefs);
        return {
          ok: true,
          slot: key,
          prefs,
          customSound: assets.customSounds[key],
          customSounds: assets.customSounds,
          customAudio: assets.customAudio
        };
      } catch (err) {
        return { ok: false, error: err.message || '打开文件选择器失败' };
      }
    });

    ipcMain.handle('neko-hud:reset-audio', async (_event, slot) => {
      try {
        const current = loadPrefs();
        const nextCustomSounds = { ...(current.customSounds || {}) };
        const nextCustomSoundNames = { ...(current.customSoundNames || {}) };
        const targets = (slot && CUSTOM_SOUND_SLOTS.includes(slot)) ? [slot] : CUSTOM_SOUND_SLOTS;
        for (const k of targets) {
          if (nextCustomSounds[k] && nextCustomSounds[k].startsWith(CUSTOM_SOUNDS_DIR)) {
            try { fs.rmSync(nextCustomSounds[k], { force: true }); } catch {}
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
        const prefs = savePrefs(patch);
        const assets = loadBootAssets(prefs);
        return {
          ok: true,
          slot: slot || '',
          prefs,
          customSounds: assets.customSounds,
          customAudio: assets.customAudio
        };
      } catch (err) {
        return { ok: false, error: err.message || '恢复默认音效失败' };
      }
    });

    ipcMain.handle('neko-hud:pick-frame', async (event, frameKey) => {
      try {
        const key = FRAME_KEYS.includes(frameKey) ? frameKey : 'idle';
        const labelMap = { idle: '主形象', eat: '思考(吃大米)差分', xd: '戳一下(><)差分', grin: '彩蛋(呲牙笑)差分', wait: '确认/审查差分' };
        const res = await showOpenDialogSafe(event, {
          title: `选择自定义${labelMap[key] || '形象'}图片 (支持 PNG/WebP/JPG/GIF)`,
          filters: [
            { name: '图片文件', extensions: ['png', 'webp', 'jpg', 'jpeg', 'gif'] }
          ],
          properties: ['openFile']
        });
        if (!res || res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
          return { ok: false, canceled: true };
        }
        const srcPath = res.filePaths[0];
        const ext = path.extname(srcPath).toLowerCase();
        const mime = IMAGE_MIME_MAP[ext];
        if (!mime) return { ok: false, error: '不支持的图片格式' };
        const st = fs.statSync(srcPath);
        if (!st.isFile() || st.size <= 0 || st.size > 6 * 1024 * 1024) {
          return { ok: false, error: '图片为空或超过 6MB 限制' };
        }
        fs.mkdirSync(CUSTOM_ASSETS_DIR, { recursive: true });
        for (const existingExt of Object.keys(IMAGE_MIME_MAP)) {
          const oldFile = path.join(CUSTOM_ASSETS_DIR, `${key}${existingExt}`);
          if (fs.existsSync(oldFile)) {
            try { fs.rmSync(oldFile, { force: true }); } catch {}
          }
        }
        const destPath = path.join(CUSTOM_ASSETS_DIR, `${key}${ext}`);
        fs.copyFileSync(srcPath, destPath);
        const dataUrl = readImageDataUrl(destPath, 6 * 1024 * 1024);
        if (!dataUrl) return { ok: false, error: '读取自定义图片失败' };

        const current = loadPrefs();
        const nextCustomFrames = { ...(current.customFrames || {}), [key]: destPath };
        const prefs = savePrefs({ customFrames: nextCustomFrames });
        return { ok: true, frameKey: key, dataUrl, prefs };
      } catch (err) {
        return { ok: false, error: err.message || '打开图片选择器失败' };
      }
    });

    ipcMain.handle('neko-hud:reset-frames', async (_event, frameKey) => {
      try {
        const current = loadPrefs();
        const nextCustomFrames = { ...(current.customFrames || {}) };
        const targets = (frameKey && FRAME_KEYS.includes(frameKey)) ? [frameKey] : FRAME_KEYS;
        for (const k of targets) {
          if (nextCustomFrames[k] && nextCustomFrames[k].startsWith(CUSTOM_ASSETS_DIR)) {
            try { fs.rmSync(nextCustomFrames[k], { force: true }); } catch {}
          }
          nextCustomFrames[k] = '';
        }
        const prefs = savePrefs({ customFrames: nextCustomFrames });
        const assets = loadBootAssets(prefs);
        return { ok: true, prefs, frames: assets.frames, defaultFrames: assets.defaultFrames, builtinSkins: assets.builtinSkins };
      } catch (err) {
        return { ok: false, error: err.message || '恢复默认形象失败' };
      }
    });

    ipcMain.handle('neko-hud:get-state', async (_event, convId, forceRefresh) => {
      const normalizedConvId = typeof convId === 'string' ? convId.trim().toLowerCase() : '';
      const info = findSidecarServerInfo();
      if (info && info.port) {
        const qs = new URLSearchParams();
        qs.set('convId', normalizedConvId);
        qs.set('strict', '1');
        if (forceRefresh) qs.set('refresh', '1');
        if (info.token) qs.set('token', info.token);
        const host = info.host || '127.0.0.1';
        const headers = info.token ? { 'X-Sidecar-Token': info.token } : {};
        const summaryPromise = httpJsonRequest({
          host,
          port: info.port,
          path: `/api/hud-summary?${qs.toString()}`,
          headers,
          timeoutMs: 1400
        });
        let quotaPromise = null;
        if (forceRefresh === 'turn-end') {
          const qQs = new URLSearchParams();
          qQs.set('refresh', '1');
          if (info.token) qQs.set('token', info.token);
          quotaPromise = httpJsonRequest({
            host,
            port: info.port,
            path: `/api/quota?${qQs.toString()}`,
            headers,
            timeoutMs: 2200
          });
        }
        const liveWaitingPromise = fetchLiveWaitingProjects(Boolean(forceRefresh));
        const [res, qRes, liveWait] = await Promise.all([summaryPromise, quotaPromise, liveWaitingPromise]);
        if (res.ok && res.data) {
          if (qRes && qRes.ok && qRes.data && qRes.data.quota) {
            res.data.quota = qRes.data.quota;
          }
          if (qRes && qRes.ok && qRes.data && Array.isArray(qRes.data.accountQuotas)) {
            res.data.accountQuotas = qRes.data.accountQuotas;
          } else if (!Array.isArray(res.data.accountQuotas)) {
            res.data.accountQuotas = listAccountQuotas();
          }
          if (!normalizedConvId) res.data.conv = null;

          // Merge live Language Server waitingProjects (authoritative across all projects) with Sidecar list
          const sidecarWait = Array.isArray(res.data.waitingProjects) ? res.data.waitingProjects : [];
          const liveList = liveWait && Array.isArray(liveWait.waitingProjects) ? liveWait.waitingProjects : [];
          const baseList = liveWait && liveWait.summaries ? liveList : sidecarWait;
          const mergedMap = new Map();
          for (const item of baseList) {
            if (item && item.convId) mergedMap.set(item.convId, item);
          }
          if (liveWait && liveWait.summaries) {
            for (const item of sidecarWait) {
              if (item && item.convId && !mergedMap.has(item.convId) && !liveWait.summaries[item.convId]) {
                mergedMap.set(item.convId, item);
              }
            }
          }
          res.data.waitingProjects = Array.from(mergedMap.values());

          if (res.data.conv && normalizedConvId) {
            const matchedWait = mergedMap.get(normalizedConvId);
            if (matchedWait && !res.data.conv.waitState) {
              res.data.conv.waitState = matchedWait.kind || 'review';
            }
            if (!res.data.conv.projectName) {
              const traj = liveWait && liveWait.summaries ? liveWait.summaries[normalizedConvId] : null;
              const tm = traj && traj.trajectoryMetadata && typeof traj.trajectoryMetadata === 'object' ? traj.trajectoryMetadata : {};
              const projId = typeof tm.projectId === 'string' ? tm.projectId : '';
              const wsUris = collectTrajectoryWorkspaceUris(traj);
              res.data.conv.projectName = (matchedWait && matchedWait.projectName) ||
                ((projId || wsUris.length > 0) ? resolveProjectName(projId, wsUris, res.data.conv.title) : '');
            }
          }
          return res.data;
        }
      }
      return getFallbackSummary(normalizedConvId, Boolean(forceRefresh));
    });

    ipcMain.handle('neko-hud:forget-account', async (_event, email) => {
      const targetEmail = String(email || '').trim().toLowerCase();
      let accountQuotas = forgetAccountQuotaLocal(targetEmail);
      try {
        const info = findSidecarServerInfo();
        if (info && info.port && targetEmail) {
          const payload = JSON.stringify({ email: targetEmail });
          await new Promise((resolve) => {
            const req = http.request({
              hostname: info.host || '127.0.0.1',
              port: info.port,
              path: '/api/account-quotas/forget' + (info.token ? `?token=${encodeURIComponent(info.token)}` : ''),
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
                ...(info.token ? { 'X-Sidecar-Token': info.token } : {})
              },
              timeout: 1500
            }, (res) => {
              let b = '';
              res.on('data', (c) => { b += c; });
              res.on('end', () => {
                try {
                  const j = JSON.parse(b);
                  if (j && Array.isArray(j.accountQuotas)) accountQuotas = j.accountQuotas;
                } catch {}
                resolve();
              });
            });
            req.on('error', () => resolve());
            req.on('timeout', () => { try { req.destroy(); } catch {} resolve(); });
            req.write(payload);
            req.end();
          });
        }
      } catch {}
      return { ok: true, accountQuotas };
    });

    ipcMain.handle('neko-hud:get-breakdown', async (_event, convId) => {
      const normalizedConvId = typeof convId === 'string' ? convId.trim().toLowerCase() : '';
      if (!UUID_RE.test(normalizedConvId)) {
        return {
          id: '',
          currentTokens: 0,
          observedCeiling: 0,
          contextSource: 'none',
          compactCount: 0,
          rounds: 0,
          steps: 0,
          tokPerSec: 0,
          ttftMs: 0,
          cacheHitPct: null,
          totalInputTokens: 0,
          totalCacheReadTokens: 0,
          totalOutputTokens: 0,
          totalTokens: 0,
          serverTokenBreakdown: null,
          categories: [],
          activeSkills: [],
          heaviestSteps: [],
          topFiles: []
        };
      }
      const info = findSidecarServerInfo();
      if (info && info.port) {
        const qs = new URLSearchParams({ id: normalizedConvId });
        if (info.token) qs.set('token', info.token);
        const res = await httpJsonRequest({
          host: info.host || '127.0.0.1',
          port: info.port,
          path: `/api/context-breakdown?${qs.toString()}`,
          headers: info.token ? { 'X-Sidecar-Token': info.token } : {},
          timeoutMs: 2500
        });
        if (res.ok && res.data) return res.data;
      }
      const fb = await getFallbackSummary(normalizedConvId, true);
      return {
        id: fb.conv ? fb.conv.id : convId,
        currentTokens: fb.conv ? fb.conv.contextTokens : 0,
        observedCeiling: fb.conv ? fb.conv.contextMaxTokens : 0,
        contextSource: fb.conv ? fb.conv.contextSource : 'server',
        compactCount: fb.conv ? fb.conv.compactions : 0,
        rounds: fb.conv ? fb.conv.rounds : 0,
        steps: fb.conv ? fb.conv.steps : 0,
        tokPerSec: fb.conv ? fb.conv.tokPerSec : 0,
        ttftMs: fb.conv ? fb.conv.ttftMs : 0,
        cacheHitPct: fb.conv ? fb.conv.cacheHitPct : null,
        totalInputTokens: fb.conv ? fb.conv.inputTokens : 0,
        totalCacheReadTokens: fb.conv ? fb.conv.cacheReadTokens : 0,
        totalOutputTokens: fb.conv ? fb.conv.outputTokens : 0,
        totalTokens: fb.conv ? fb.conv.totalTokens : 0,
        serverTokenBreakdown: fb.conv ? fb.conv.tokenBreakdown : null,
        categories: [],
        activeSkills: [],
        heaviestSteps: [],
        topFiles: []
      };
    });

    ipcMain.handle('neko-hud:list-conversations', async () => {
      const info = findSidecarServerInfo();
      if (info && info.port) {
        const qs = info.token ? `?token=${encodeURIComponent(info.token)}` : '';
        const res = await httpJsonRequest({
          host: info.host || '127.0.0.1',
          port: info.port,
          path: `/api/status${qs}`,
          headers: info.token ? { 'X-Sidecar-Token': info.token } : {},
          timeoutMs: 1500
        });
        if (res.ok && res.data && Array.isArray(res.data.conversations)) {
          return res.data.conversations.slice(0, 12).map((c) => ({
            id: c.id,
            title: c.title || c.firstPrompt || c.id.slice(0, 8),
            rounds: c.rounds || c.promptCount || 0,
            steps: c.steps || 0,
            contextPct: c.contextRatio !== null ? Math.round(c.contextRatio * 1000) / 10 : null,
            totalTokens: c.totalTokens || 0,
            cacheHitPct: c.cacheHitPct
          }));
        }
      }
      return [];
    });

    ipcMain.handle('neko-hud:get-daily-tokens', async (_event, days = 14, forceRefresh = false) => {
      const nDays = Math.max(1, Math.min(366, parseInt(String(days || '14'), 10) || 14));
      const info = findSidecarServerInfo();
      if (info && info.port) {
        const qs = new URLSearchParams({ days: String(nDays) });
        if (forceRefresh) qs.set('refresh', '1');
        if (info.token) qs.set('token', info.token);
        const res = await httpJsonRequest({
          host: info.host || '127.0.0.1',
          port: info.port,
          path: `/api/daily-tokens?${qs.toString()}`,
          headers: info.token ? { 'X-Sidecar-Token': info.token } : {},
          timeoutMs: 3000
        });
        if (res.ok && res.data && res.data.ok) return res.data;
      }
      return getFallbackDailyTokens(nDays, Boolean(forceRefresh));
    });
  } catch (err) {
    try { console.error('[Gemini-Neko-HUD] main bridge error:', err); } catch {}
  }
})();
// ===== GEMINI_NEKO_HUD_END =====
