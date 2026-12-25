#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const { readAsarLayout, patchAsarArchive, validateAsarCandidate } = require('./src/asar_patcher');

const REPO_ROOT = __dirname;
const PLUGIN_ID = 'gemini-neko-cockpit';
const IS_CUSTOM_CONFIG_DIR = Boolean(process.env.ANTIGRAVITY_CONFIG_DIR);
const GEMINI_CONFIG_DIR = IS_CUSTOM_CONFIG_DIR
  ? path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR)
  : path.join(os.homedir(), '.gemini', 'config');

const PLUGIN_DEST_DIR = path.join(GEMINI_CONFIG_DIR, 'plugins', PLUGIN_ID);
const HUD_DEST_DIR = path.join(PLUGIN_DEST_DIR, 'hud');
const SIDECAR_DEST_DIR = path.join(PLUGIN_DEST_DIR, 'sidecars', 'neko-cockpit');
const ASSETS_DEST_DIR = path.join(PLUGIN_DEST_DIR, 'assets');
const SKILL_DEST_DIR = path.join(PLUGIN_DEST_DIR, 'skills', PLUGIN_ID);

const HUD_BEGIN = '// ===== GEMINI_NEKO_HUD_BEGIN =====';
const HUD_END = '// ===== GEMINI_NEKO_HUD_END =====';

function resolveNodeExecutable() {
  const execPath = process.execPath;
  if (execPath && /^node(\.exe)?$/i.test(path.basename(execPath)) && fs.existsSync(execPath)) {
    return execPath.replace(/\\/g, '/');
  }
  return 'node';
}

function resolveAntigravityResourcesDir(explicitDir) {
  if (explicitDir) {
    const resolved = path.resolve(explicitDir);
    return fs.existsSync(path.join(resolved, 'app.asar')) ? resolved : '';
  }
  const candidates = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'Programs', 'antigravity', 'resources'),
      path.join(localApp, 'Programs', 'Antigravity', 'resources')
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents/Resources');
  } else {
    candidates.push(
      '/opt/Antigravity/resources',
      '/usr/share/antigravity/resources',
      path.join(os.homedir(), '.local', 'share', 'antigravity', 'resources')
    );
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'app.asar'))) return dir;
  }
  return '';
}

function isAntigravityRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', "(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue).Count"],
      { encoding: 'utf8', timeout: 4000 }
    ).trim();
    return parseInt(out, 10) > 0;
  } catch {
    return false;
  }
}

function killAntigravityWindows() {
  if (process.platform !== 'win32') return;
  try {
    execFileSync('taskkill.exe', ['/f', '/im', 'Antigravity.exe', '/t'], { stdio: 'ignore', timeout: 6000 });
  } catch {}
}

function relaunchAntigravityWindows(resourcesDir, options = {}) {
  if (process.platform !== 'win32' || !resourcesDir) return;
  const exe = path.join(path.dirname(resourcesDir), 'Antigravity.exe');
  if (!fs.existsSync(exe)) return;
  let shouldIncludeCdpArg = options.withCdp !== false;
  if (shouldIncludeCdpArg) {
    try {
      const prefsPath = path.join(PLUGIN_DEST_DIR, 'hud_prefs.json');
      if (fs.existsSync(prefsPath)) {
        const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
        if (prefs && prefs.cdpInjectionEnabled === false) {
          shouldIncludeCdpArg = false;
        }
      }
    } catch {}
  }
  const launchArgs = shouldIncludeCdpArg ? ['--remote-debugging-port=0'] : [];
  try {
    const child = spawn(exe, launchArgs, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch {}
}

function stripHudMarkers(text) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\n?${esc(HUD_BEGIN)}[\\s\\S]*?${esc(HUD_END)}\\n?`, 'g');
  return String(text || '').replace(re, '').trimEnd();
}

function sleepSync(ms) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {}
  }
}

function removeDirWithRetrySync(targetDir, { maxAttempts = 8, delayMs = 250, onRetry = null } = {}) {
  if (!fs.existsSync(targetDir)) return { removed: true, attempts: 0 };

  // Remove manifest files first so Antigravity does not respawn the always-on Sidecar during deletion
  for (const rel of [path.join('sidecars', 'neko-cockpit', 'sidecar.json'), 'plugin.json']) {
    try {
      const fp = path.join(targetDir, rel);
      if (fs.existsSync(fp)) fs.rmSync(fp, { force: true });
    } catch {}
  }

  let lastErr = null;
  const retryableCodes = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      return { removed: true, attempts: attempt };
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if (!retryableCodes.has(code) || attempt >= maxAttempts) {
        throw err;
      }
      if (typeof onRetry === 'function') {
        try { onRetry(attempt, err); } catch {}
      }
      sleepSync(delayMs);
    }
  }
  throw lastErr || new Error(`Failed to remove directory: ${targetDir}`);
}

function restartRunningSidecarServer() {
  const killedPids = new Set();
  const ptrCandidates = [
    path.join(PLUGIN_DEST_DIR, 'runtime_server.json')
  ];
  if (!IS_CUSTOM_CONFIG_DIR) {
    if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
      ptrCandidates.push(
        path.join(path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR), 'sidecar_data', PLUGIN_ID, 'neko-cockpit', 'data', 'server_info.json')
      );
    } else {
      ptrCandidates.push(
        path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', PLUGIN_ID, 'neko-cockpit', 'data', 'server_info.json')
      );
    }
  }
  for (const fp of ptrCandidates) {
    try {
      if (!fs.existsSync(fp)) continue;
      const info = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const pid = Number(info && info.pid);
      if (pid > 0 && pid !== process.pid && !killedPids.has(pid)) {
        process.kill(pid, 'SIGTERM');
        killedPids.add(pid);
      }
    } catch {}
  }
}

function installSidecarPlugin() {
  const nodeBin = resolveNodeExecutable();
  fs.mkdirSync(HUD_DEST_DIR, { recursive: true });
  fs.mkdirSync(SIDECAR_DEST_DIR, { recursive: true });
  fs.mkdirSync(ASSETS_DEST_DIR, { recursive: true });
  fs.mkdirSync(SKILL_DEST_DIR, { recursive: true });

  fs.copyFileSync(path.join(REPO_ROOT, 'plugin.json'), path.join(PLUGIN_DEST_DIR, 'plugin.json'));
  if (fs.existsSync(path.join(REPO_ROOT, 'README.md'))) {
    fs.copyFileSync(path.join(REPO_ROOT, 'README.md'), path.join(PLUGIN_DEST_DIR, 'README.md'));
  }

  for (const filename of ['main_bridge.js', 'preload_hud.js']) {
    const src = path.join(REPO_ROOT, 'hud', filename);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(HUD_DEST_DIR, filename));
    }
  }

  for (const f of ['logo.png']) {
    const src = path.join(REPO_ROOT, 'assets', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(ASSETS_DEST_DIR, f));
  }
  const framesSrcDir = path.join(REPO_ROOT, 'assets', 'frames');
  const framesDestDir = path.join(ASSETS_DEST_DIR, 'frames');
  if (fs.existsSync(framesSrcDir)) {
    fs.mkdirSync(framesDestDir, { recursive: true });
    for (const f of fs.readdirSync(framesSrcDir)) {
      if (/\.(webp|png)$/i.test(f)) {
        fs.copyFileSync(path.join(framesSrcDir, f), path.join(framesDestDir, f));
      }
    }
  }
  const skinsSrcDir = path.join(REPO_ROOT, 'assets', 'skins');
  const skinsDestDir = path.join(ASSETS_DEST_DIR, 'skins');
  if (fs.existsSync(skinsSrcDir)) {
    fs.mkdirSync(skinsDestDir, { recursive: true });
    for (const skinName of fs.readdirSync(skinsSrcDir)) {
      const srcSub = path.join(skinsSrcDir, skinName);
      if (!fs.statSync(srcSub).isDirectory()) continue;
      const destSub = path.join(skinsDestDir, skinName);
      fs.mkdirSync(destSub, { recursive: true });
      for (const f of fs.readdirSync(srcSub)) {
        if (/\.(webp|png)$/i.test(f)) {
          fs.copyFileSync(path.join(srcSub, f), path.join(destSub, f));
        }
      }
    }
  }
  const soundsSrcDir = path.join(REPO_ROOT, 'assets', 'sounds');
  const soundsDestDir = path.join(ASSETS_DEST_DIR, 'sounds');
  if (fs.existsSync(soundsSrcDir)) {
    fs.mkdirSync(soundsDestDir, { recursive: true });
    for (const f of fs.readdirSync(soundsSrcDir)) {
      if (/\.(wav|mp3|ogg)$/i.test(f)) {
        fs.copyFileSync(path.join(soundsSrcDir, f), path.join(soundsDestDir, f));
      }
    }
  }
  for (const oldFile of ['neko_strip.webp', 'neko_strip.png']) {
    try { fs.rmSync(path.join(ASSETS_DEST_DIR, oldFile), { force: true }); } catch {}
  }

  fs.copyFileSync(
    path.join(REPO_ROOT, 'skills', PLUGIN_ID, 'SKILL.md'),
    path.join(SKILL_DEST_DIR, 'SKILL.md')
  );

  const sidecarManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'sidecar.json'), 'utf8')
  );
  sidecarManifest.command = nodeBin;
  // Preserve show_in_toolbar preference if already pinned by the user
  try {
    let keepPinned = false;
    const existingManifestPath = path.join(SIDECAR_DEST_DIR, 'sidecar.json');
    if (fs.existsSync(existingManifestPath)) {
      const existingManifest = JSON.parse(fs.readFileSync(existingManifestPath, 'utf8'));
      if (existingManifest && existingManifest.ui_config && Array.isArray(existingManifest.ui_config.views) && existingManifest.ui_config.views[0] && existingManifest.ui_config.views[0].show_in_toolbar === true) {
        keepPinned = true;
      }
    }
    const prefsPath = path.join(PLUGIN_DEST_DIR, 'hud_prefs.json');
    if (!keepPinned && fs.existsSync(prefsPath)) {
      const savedPrefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      if (savedPrefs && savedPrefs.pinObserverToolbar === true) {
        keepPinned = true;
      }
    }
    if (keepPinned && sidecarManifest.ui_config && Array.isArray(sidecarManifest.ui_config.views) && sidecarManifest.ui_config.views[0]) {
      sidecarManifest.ui_config.views[0].show_in_toolbar = true;
    }
  } catch {}
  fs.writeFileSync(
    path.join(SIDECAR_DEST_DIR, 'sidecar.json'),
    JSON.stringify(sidecarManifest, null, 2) + '\n',
    'utf8'
  );

  for (const filename of ['server.cjs', 'ui.html', 'hud_host_bridge.cjs', 'cdp_injector.cjs']) {
    fs.copyFileSync(
      path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', filename),
      path.join(SIDECAR_DEST_DIR, filename)
    );
  }

  // Keep market-cloned CLI scripts in sync when PLUGIN_DEST_DIR already contains setup.cjs
  if (path.resolve(PLUGIN_DEST_DIR) !== path.resolve(REPO_ROOT) && fs.existsSync(path.join(PLUGIN_DEST_DIR, 'setup.cjs'))) {
    try {
      fs.copyFileSync(path.join(REPO_ROOT, 'setup.cjs'), path.join(PLUGIN_DEST_DIR, 'setup.cjs'));
      const asarPatcherSrc = path.join(REPO_ROOT, 'src', 'asar_patcher.js');
      if (fs.existsSync(asarPatcherSrc)) {
        fs.mkdirSync(path.join(PLUGIN_DEST_DIR, 'src'), { recursive: true });
        fs.copyFileSync(asarPatcherSrc, path.join(PLUGIN_DEST_DIR, 'src', 'asar_patcher.js'));
      }
    } catch {}
  }

  // Keep existing ag-plugin-hub cached copy in sync (never creates .ag-plugin-hub if absent)
  const hubHome = process.env.AG_PLUGIN_HUB_HOME || (IS_CUSTOM_CONFIG_DIR ? '' : path.join(os.homedir(), '.ag-plugin-hub'));
  const hubPluginDir = hubHome ? path.join(hubHome, 'plugins', PLUGIN_ID) : '';
  if (hubPluginDir && fs.existsSync(hubPluginDir)) {
    const syncPairs = [
      ['plugin.json', 'plugin.json'],
      [path.join('hud', 'main_bridge.js'), path.join('hud', 'main_bridge.js')],
      [path.join('hud', 'preload_hud.js'), path.join('hud', 'preload_hud.js')],
      [path.join('sidecars', 'neko-cockpit', 'server.cjs'), path.join('sidecars', 'neko-cockpit', 'server.cjs')],
      [path.join('sidecars', 'neko-cockpit', 'ui.html'), path.join('sidecars', 'neko-cockpit', 'ui.html')],
      [path.join('sidecars', 'neko-cockpit', 'hud_host_bridge.cjs'), path.join('sidecars', 'neko-cockpit', 'hud_host_bridge.cjs')],
      [path.join('sidecars', 'neko-cockpit', 'cdp_injector.cjs'), path.join('sidecars', 'neko-cockpit', 'cdp_injector.cjs')]
    ];
    let syncedCount = 0;
    for (const [srcRel, destRel] of syncPairs) {
      const src = path.join(REPO_ROOT, srcRel);
      const dest = path.join(hubPluginDir, destRel);
      if (fs.existsSync(src)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        syncedCount++;
      }
    }
    if (syncedCount > 0) {
      console.log(`[gemini-neko-cockpit] Synced ${syncedCount} files to existing Plugin Hub copy: ${hubPluginDir}`);
    }
    const resolvedPath = path.join(hubPluginDir, 'ag-hub-resolved.json');
    if (fs.existsSync(resolvedPath)) {
      try {
        const resolved = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
        const repoPlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
        const bridgeSrc = fs.readFileSync(path.join(REPO_ROOT, 'hud', 'main_bridge.js'), 'utf8');
        const ipcChannels = Array.from(
          new Set([...bridgeSrc.matchAll(/ipcMain\.handle\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))
        ).sort();
        if (repoPlugin.version) resolved.version = repoPlugin.version;
        if (repoPlugin.description) resolved.description = repoPlugin.description;
        if (ipcChannels.length > 0) resolved.ipcChannels = ipcChannels;
        fs.writeFileSync(resolvedPath, JSON.stringify(resolved, null, 2) + '\n', 'utf8');
      } catch {}
    }
  }

  restartRunningSidecarServer();
  return { nodeBin, pluginDir: PLUGIN_DEST_DIR, sidecarDir: SIDECAR_DEST_DIR };
}

function buildPatchedAsar(resourcesDir, stripOnly = false) {
  const asarPath = path.join(resourcesDir, 'app.asar');
  const stagedPath = path.join(resourcesDir, 'app.asar.neko-staged');
  const nekoBakPath = path.join(resourcesDir, 'app.asar.neko.bak');
  const zhBakPath = path.join(resourcesDir, 'app.asar.bak');

  if (!fs.existsSync(asarPath)) {
    return { ok: false, error: `app.asar not found in ${resourcesDir}` };
  }

  const mainBridge = fs.readFileSync(path.join(REPO_ROOT, 'hud', 'main_bridge.js'), 'utf8').trim();
  const preloadHud = fs.readFileSync(path.join(REPO_ROOT, 'hud', 'preload_hud.js'), 'utf8').trim();

  const buildDir = fs.mkdtempSync(path.join(resourcesDir, '.neko-hud-build-'));
  try {
    const sourceCopy = path.join(buildDir, 'source.asar');
    fs.copyFileSync(asarPath, sourceCopy);
    if (!stripOnly && !fs.existsSync(nekoBakPath) && !fs.existsSync(zhBakPath)) {
      fs.copyFileSync(asarPath, nekoBakPath);
    }
    const candidatePath = path.join(buildDir, 'candidate.asar');

    const modifierMap = new Map([
      [
        'dist/main.js',
        (orig) => {
          const cleaned = stripHudMarkers(orig);
          return stripOnly ? cleaned + '\n' : cleaned + '\n\n' + mainBridge + '\n';
        }
      ],
      [
        'dist/preload.js',
        (orig) => {
          const cleaned = stripHudMarkers(orig);
          return stripOnly ? cleaned + '\n' : cleaned + '\n\n' + preloadHud + '\n';
        }
      ]
    ]);

    const modified = patchAsarArchive(sourceCopy, candidatePath, modifierMap);
    if (!modified.has('dist/main.js') || !modified.has('dist/preload.js')) {
      throw new Error('app.asar is missing dist/main.js or dist/preload.js');
    }

    const requiredMarkers = stripOnly
      ? []
      : [
          { file: 'dist/main.js', marker: HUD_BEGIN },
          { file: 'dist/preload.js', marker: HUD_BEGIN }
        ];
    validateAsarCandidate(sourceCopy, candidatePath, ['dist/main.js', 'dist/preload.js'], requiredMarkers);

    for (const [relPath, buf] of modified.entries()) {
      const checkPath = path.join(buildDir, path.basename(relPath));
      fs.writeFileSync(checkPath, buf);
      execFileSync(process.execPath, ['--check', checkPath], { stdio: 'pipe' });
    }

    fs.copyFileSync(candidatePath, stagedPath);
    return { ok: true, asarPath, stagedPath };
  } finally {
    try {
      fs.rmSync(buildDir, { recursive: true, force: true });
    } catch {}
  }
}

function trySwapStagedAsar(asarPath, stagedPath, allowKill) {
  if (!fs.existsSync(stagedPath)) return { applied: false, reason: 'No staged asar' };
  const killed = Boolean(allowKill && isAntigravityRunning());
  if (killed) {
    killAntigravityWindows();
  }
  const maxAttempts = allowKill ? 20 : 1;
  const retryDelayMs = 150;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const tmpPrev = `${asarPath}.prev.${Date.now()}`;
    try {
      // On Windows, if Antigravity.exe is running, app.asar is locked and rename/copy will throw EBUSY/EPERM.
      const fd = fs.openSync(asarPath, 'r+');
      fs.closeSync(fd);
      fs.copyFileSync(asarPath, tmpPrev);
      fs.copyFileSync(stagedPath, asarPath);
      fs.rmSync(stagedPath, { force: true });
      fs.rmSync(tmpPrev, { force: true });
      return { applied: true };
    } catch (err) {
      lastErr = err;
      try {
        if (fs.existsSync(tmpPrev)) {
          fs.copyFileSync(tmpPrev, asarPath);
          fs.rmSync(tmpPrev, { force: true });
        }
      } catch {}
      const code = err && err.code;
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (attempt < maxAttempts && retryable) {
        sleepSync(retryDelayMs);
        continue;
      }
      break;
    }
  }
  return { applied: false, reason: (lastErr && (lastErr.code || lastErr.message)) || 'Swap failed', locked: true };
}

function checkAsarStatus(resourcesDir) {
  const out = {
    resourcesDir: resourcesDir || '',
    asarExists: false,
    hudMainPatched: false,
    hudPreloadPatched: false,
    hubBootstrapPatched: false,
    hubPluginActive: false,
    zhLocalizationIntact: false,
    stagedReady: false
  };
  try {
    const hubHome = process.env.AG_PLUGIN_HUB_HOME || path.join(os.homedir(), '.ag-plugin-hub');
    const hubStatePath = path.join(hubHome, 'state.json');
    const hubPreloadPath = path.join(hubHome, 'plugins', PLUGIN_ID, 'hud', 'preload_hud.js');
    if (fs.existsSync(hubStatePath) && fs.existsSync(hubPreloadPath)) {
      const hubState = JSON.parse(fs.readFileSync(hubStatePath, 'utf8'));
      const st = hubState && hubState.runtimeStatuses && hubState.runtimeStatuses[PLUGIN_ID];
      out.hubPluginActive = Boolean(st && st.status === 'active');
    }
  } catch {}
  if (!resourcesDir) return out;
  const asarPath = path.join(resourcesDir, 'app.asar');
  const stagedPath = path.join(resourcesDir, 'app.asar.neko-staged');
  out.stagedReady = fs.existsSync(stagedPath);
  if (!fs.existsSync(asarPath)) return out;
  out.asarExists = true;
  try {
    const layout = readAsarLayout(asarPath);
    const mainFile = layout.files.get('dist/main.js');
    const preloadFile = layout.files.get('dist/preload.js');
    let hubMain = false;
    let hubPreload = false;
    if (mainFile && mainFile.body) {
      out.hudMainPatched = mainFile.body.includes(Buffer.from(HUD_BEGIN, 'utf8'));
      hubMain = mainFile.body.includes(Buffer.from('AG_PLUGIN_HUB_MAIN_BEGIN', 'utf8'));
    }
    if (preloadFile && preloadFile.body) {
      out.hudPreloadPatched = preloadFile.body.includes(Buffer.from(HUD_BEGIN, 'utf8'));
      hubPreload = preloadFile.body.includes(Buffer.from('AG_PLUGIN_HUB_PRELOAD_BEGIN', 'utf8'));
      out.zhLocalizationIntact = preloadFile.body.includes(Buffer.from('AG_ZH_BEGIN:engine', 'utf8'));
    }
    out.hubBootstrapPatched = hubMain && hubPreload;
  } catch {}
  return out;
}

function buildCdpInjectorForSetup() {
  const { HudHostBridge } = require('./sidecars/neko-cockpit/hud_host_bridge.cjs');
  const { CdpHudInjector } = require('./sidecars/neko-cockpit/cdp_injector.cjs');
  const bridge = new HudHostBridge({ pluginDir: PLUGIN_DEST_DIR, syncBundledAssets: false });
  const cdpOpts = {
    pluginDir: PLUGIN_DEST_DIR,
    hudBridge: bridge,
    pollIntervalMs: 60000
  };
  if (process.env.ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE) {
    cdpOpts.devToolsActivePortPaths = [path.resolve(process.env.ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE)];
    cdpOpts.processPortScanner = async () => [];
  }
  if (process.env.ANTIGRAVITY_SHORTCUT_DIRS) {
    cdpOpts.shortcutDirs = process.env.ANTIGRAVITY_SHORTCUT_DIRS.split(path.delimiter).filter(Boolean);
  } else if (IS_CUSTOM_CONFIG_DIR) {
    cdpOpts.shortcutDirs = [path.join(PLUGIN_DEST_DIR, '_isolated_shortcuts')];
  }
  return { bridge, injector: new CdpHudInjector(cdpOpts) };
}

async function inspectCdpRuntimeStatus() {
  const { cdpHttpGetJson, selectHostPageTargets } = require('./sidecars/neko-cockpit/cdp_injector.cjs');
  const { bridge, injector } = buildCdpInjectorForSetup();
  let prefs = { cdpInjectionEnabled: true, cdpAutoPatchShortcuts: true };
  if (fs.existsSync(PLUGIN_DEST_DIR)) {
    try {
      prefs = bridge.loadPrefs();
    } catch {}
  }
  const hudScriptsInstalled =
    fs.existsSync(path.join(HUD_DEST_DIR, 'preload_hud.js')) &&
    fs.existsSync(path.join(HUD_DEST_DIR, 'main_bridge.js')) &&
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'hud_host_bridge.cjs')) &&
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'cdp_injector.cjs'));

  let sidecarPort = null;
  try {
    const ptrPath = path.join(PLUGIN_DEST_DIR, 'runtime_server.json');
    if (fs.existsSync(ptrPath)) {
      const info = JSON.parse(fs.readFileSync(ptrPath, 'utf8'));
      const p = Number(info && info.port);
      if (Number.isInteger(p) && p > 0) sidecarPort = p;
    }
  } catch {}

  let activePort = null;
  let portSource = '';
  let fallbackPort = null;
  let fallbackSource = '';
  try {
    const allowScan = !process.env.ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE;
    const candidates = await injector.discoverCdpPorts({ allowProcessScan: allowScan });
    const excludedPorts = sidecarPort ? [sidecarPort] : [];
    for (const cand of candidates) {
      if (sidecarPort && cand.port === sidecarPort) continue;
      try {
        const list = await cdpHttpGetJson({
          host: '127.0.0.1',
          port: cand.port,
          path: '/json/list',
          timeoutMs: 1000
        });
        if (!Array.isArray(list)) continue;
        const pageTargets = selectHostPageTargets(list, cand.port, excludedPorts);
        if (pageTargets.length > 0) {
          activePort = cand.port;
          portSource = cand.source || 'detected';
          break;
        }
        if (
          fallbackPort === null &&
          cand.source !== 'memory_cache' &&
          cand.source !== 'disk_cache'
        ) {
          fallbackPort = cand.port;
          fallbackSource = cand.source || 'detected';
        }
      } catch {}
    }
    if (activePort === null && fallbackPort !== null) {
      activePort = fallbackPort;
      portSource = fallbackSource;
    }
  } catch {}

  let shortcutReport = null;
  try {
    shortcutReport = await injector.ensureCdpLaunchShortcuts({ dryRun: true });
  } catch {}
  const shortcutReady = Boolean(
    shortcutReport && ((shortcutReport.alreadyOk || 0) > 0 || (shortcutReport.patched || 0) > 0)
  );

  return {
    cdpInjectionEnabled: prefs.cdpInjectionEnabled !== false,
    cdpAutoPatchShortcuts: prefs.cdpAutoPatchShortcuts !== false,
    hudScriptsInstalled,
    activePort,
    portSource,
    shortcutReady,
    shortcutReport
  };
}

async function checkStatus(resourcesDir) {
  const pluginOk = fs.existsSync(path.join(PLUGIN_DEST_DIR, 'plugin.json'));
  const hudOk =
    fs.existsSync(path.join(HUD_DEST_DIR, 'preload_hud.js')) &&
    fs.existsSync(path.join(HUD_DEST_DIR, 'main_bridge.js'));
  const sidecarOk =
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'sidecar.json')) &&
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'server.cjs')) &&
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'ui.html')) &&
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'hud_host_bridge.cjs')) &&
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'cdp_injector.cjs'));
  const assetsOk =
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'logo.png')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'frames', 'idle.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'frames', 'eat.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'frames', 'xd.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'frames', 'grin.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'frames', 'wait.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'skins', 'heterochromia', 'idle.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'skins', 'heterochromia', 'eat.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'skins', 'heterochromia', 'xd.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'skins', 'heterochromia', 'grin.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'skins', 'heterochromia', 'wait.webp')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'sounds', 'boing_press.wav')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'sounds', 'boing_release.wav')) &&
    fs.existsSync(path.join(ASSETS_DEST_DIR, 'sounds', 'review_alert.wav'));
  const skillOk = fs.existsSync(path.join(SKILL_DEST_DIR, 'SKILL.md'));
  const asarStatus = checkAsarStatus(resourcesDir);
  const cdpStatus = await inspectCdpRuntimeStatus();

  const report = {
    platform: process.platform,
    configDir: GEMINI_CONFIG_DIR,
    pluginInstalled: pluginOk,
    hudInstalled: hudOk,
    sidecarInstalled: sidecarOk,
    assetsInstalled: assetsOk,
    skillInstalled: skillOk,
    cdpStatus,
    asarStatus
  };
  console.log(JSON.stringify(report, null, 2));
  if (!pluginOk || !hudOk || !sidecarOk || !assetsOk || !skillOk) process.exitCode = 1;
}

async function runDoctor(args, resourcesDir) {
  const { AgyCockpitServer } = require('./sidecars/neko-cockpit/server.cjs');
  const srvOpts = {
    pluginDir: PLUGIN_DEST_DIR,
    cdpInjector: false
  };
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
    srvOpts.appDataDir = path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR);
  }
  if (IS_CUSTOM_CONFIG_DIR) {
    srvOpts.projectsDir = path.join(GEMINI_CONFIG_DIR, 'projects');
  }
  const localSrv = new AgyCockpitServer(srvOpts);
  localSrv.refreshProjectsRegistry(true);
  localSrv.refreshIndex({ force: true });
  const diag = await localSrv.runDiagnostics({ refresh: true, offlineMode: true });
  const asarStatus = checkAsarStatus(resourcesDir);
  const cdpStatus = await inspectCdpRuntimeStatus();

  let hudBridgeStatus = 'fail';
  let hudBridgeDetail = 'ASAR bridge not installed yet and CDP dynamic injection is disabled.';
  if (asarStatus.hudMainPatched && asarStatus.hudPreloadPatched) {
    hudBridgeStatus = 'pass';
    hudBridgeDetail = `Patched inside app.asar (AG_ZH intact: ${asarStatus.zhLocalizationIntact})`;
  } else if (asarStatus.hubBootstrapPatched && asarStatus.hubPluginActive) {
    hudBridgeStatus = 'pass';
    hudBridgeDetail = 'Active via ag-plugin-hub runtime (app.asar hub bootstrap intact)';
  } else if (cdpStatus.cdpInjectionEnabled) {
    if (!cdpStatus.hudScriptsInstalled) {
      hudBridgeStatus = 'fail';
      hudBridgeDetail = 'CDP dynamic injection enabled, but hud/preload_hud.js or cdp_injector.cjs is missing in plugin directory. Run `node setup.cjs --cdp`.';
    } else if (cdpStatus.activePort) {
      hudBridgeStatus = 'pass';
      hudBridgeDetail = `Active via CDP dynamic injection (127.0.0.1:${cdpStatus.activePort}, source=${cdpStatus.portSource}; update-proof without app.asar patch).`;
    } else {
      hudBridgeStatus = 'warn';
      hudBridgeDetail = cdpStatus.shortcutReady
        ? 'CDP dynamic injection enabled & launch shortcuts ready, awaiting client relaunch via shortcut to open CDP port.'
        : 'CDP dynamic injection enabled, awaiting --remote-debugging-port=0 launch (run `node setup.cjs --cdp` or repair shortcuts in sidebar, then relaunch Antigravity once).';
    }
  } else if (asarStatus.stagedReady) {
    hudBridgeStatus = 'warn';
    hudBridgeDetail = 'Candidate ASAR staged; run 双击安装观察窗补丁.bat while Antigravity is closed to apply.';
  }

  const contracts = [
    {
      id: 'neko_plugin_files',
      title: 'Antigravity Observer & Gemini Catgirl Widget Assets Sync',
      status:
        fs.existsSync(path.join(PLUGIN_DEST_DIR, 'plugin.json')) &&
        fs.existsSync(path.join(HUD_DEST_DIR, 'preload_hud.js')) &&
        fs.existsSync(path.join(SIDECAR_DEST_DIR, 'server.cjs')) &&
        fs.existsSync(path.join(SIDECAR_DEST_DIR, 'hud_host_bridge.cjs')) &&
        fs.existsSync(path.join(SIDECAR_DEST_DIR, 'cdp_injector.cjs')) &&
        fs.existsSync(path.join(ASSETS_DEST_DIR, 'logo.png')) &&
        fs.existsSync(path.join(ASSETS_DEST_DIR, 'frames', 'idle.webp')) &&
        fs.existsSync(path.join(ASSETS_DEST_DIR, 'frames', 'wait.webp')) &&
        fs.existsSync(path.join(ASSETS_DEST_DIR, 'skins', 'heterochromia', 'idle.webp')) &&
        fs.existsSync(path.join(ASSETS_DEST_DIR, 'skins', 'heterochromia', 'wait.webp')) &&
        fs.existsSync(path.join(ASSETS_DEST_DIR, 'sounds', 'boing_release.wav')) &&
        fs.existsSync(path.join(ASSETS_DEST_DIR, 'sounds', 'review_alert.wav'))
          ? 'pass'
          : 'fail',
      detail: `Plugin dir: ${PLUGIN_DEST_DIR}`
    },
    {
      id: 'neko_window_hud_patch',
      title: 'In-Window Context Observer & Input Stats Bar Bridge (CDP / ASAR)',
      status: hudBridgeStatus,
      detail: hudBridgeDetail
    },
    ...(diag.contracts || [])
  ];

  const failCount = contracts.filter((c) => c.status === 'fail').length;
  const warnCount = contracts.filter((c) => c.status === 'warn').length;
  const passCount = contracts.filter((c) => c.status === 'pass').length;
  if (args.includes('--json')) {
    console.log(JSON.stringify({ status: failCount ? 'fail' : (warnCount ? 'warn' : 'ok'), summary: { passCount, warnCount, failCount }, contracts }, null, 2));
  } else {
    console.log(`[gemini-neko-cockpit doctor] ${passCount} passed, ${warnCount} warnings, ${failCount} failed`);
    for (const c of contracts) {
      const tag = c.status === 'pass' ? '[PASS]' : (c.status === 'warn' ? '[WARN]' : '[FAIL]');
      console.log(`${tag} ${c.id}: ${c.title} -> ${c.detail}`);
    }
  }
  if (failCount > 0) process.exitCode = 1;
}

async function main() {
  const args = process.argv.slice(2);
  const idxDir = args.indexOf('--install-dir');
  const explicitDir = idxDir !== -1 ? args[idxDir + 1] : '';
  const resourcesDir = resolveAntigravityResourcesDir(explicitDir);

  if (args.includes('--check')) {
    await checkStatus(resourcesDir);
    return;
  }

  if (args.includes('--doctor')) {
    await runDoctor(args, resourcesDir);
    return;
  }

  if (args.includes('--cdp')) {
    const sidecarRes = installSidecarPlugin();
    const { bridge, injector } = buildCdpInjectorForSetup();
    bridge.savePrefs({ cdpInjectionEnabled: true });
    let shortcutReport = null;
    try {
      shortcutReport = await injector.ensureCdpLaunchShortcuts({ force: true });
    } catch (err) {
      shortcutReport = { ok: false, error: err && err.message ? err.message : String(err) };
    }
    const cdpStatus = await inspectCdpRuntimeStatus();
    console.log('[gemini-neko-cockpit] CDP dynamic injection mode installed (no app.asar modification):', sidecarRes.pluginDir);
    console.log('  Sidecar pill: [反重力观察窗](sidecar://gemini-neko-cockpit/neko-cockpit/ui.html)');
    if (shortcutReport) {
      if (shortcutReport.guidance) {
        console.log('  Shortcuts:', shortcutReport.guidance);
      } else if (shortcutReport.error) {
        console.log('  Shortcuts check warning:', shortcutReport.error);
      } else {
        console.log(
          `  Shortcuts checked=${shortcutReport.checked || 0}, patched=${shortcutReport.patched || 0}, alreadyOk=${shortcutReport.alreadyOk || 0}`
        );
      }
    }
    if (cdpStatus.activePort) {
      console.log(`  Active CDP port detected on 127.0.0.1:${cdpStatus.activePort} (${cdpStatus.portSource}) — Sidecar will inject HUD automatically without restarting Antigravity!`);
    } else {
      console.log('  No active CDP port detected on the running Antigravity instance yet; close and reopen Antigravity once via its Start Menu / Desktop / Taskbar shortcut to activate CDP dynamic injection.');
    }
    return;
  }

  if (args.includes('--uninstall')) {
    // 1. Hot-dispose live CDP-injected HUD inside running Antigravity windows
    let injector = null;
    try {
      ({ injector } = buildCdpInjectorForSetup());
      const disposeRes = await Promise.race([
        injector.disposeAllInjectedTargets(),
        new Promise((resolve) => {
          const t = setTimeout(() => resolve({ disposedCount: 0, timedOut: true }), 4000);
          t.unref?.();
        })
      ]);
      console.log('[gemini-neko-cockpit] Uninstall CDP HUD dispose:', disposeRes);
    } catch (err) {
      console.log('[gemini-neko-cockpit] Uninstall CDP HUD dispose warning:', err && err.message ? err.message : String(err));
    }

    // 2. Revert only plugin-added --remote-debugging-port=0 flags on launch shortcuts
    if (injector) {
      try {
        const revertRes = await injector.revertCdpLaunchShortcuts();
        console.log('[gemini-neko-cockpit] Uninstall shortcut revert:', {
          platform: revertRes.platform,
          checked: revertRes.checked || 0,
          reverted: revertRes.reverted || 0,
          alreadyClean: revertRes.alreadyClean || 0
        });
      } catch (err) {
        console.log('[gemini-neko-cockpit] Uninstall shortcut revert warning:', err && err.message ? err.message : String(err));
      }
    }

    // 3. Stop Sidecar and delete plugin directory with retry to avoid Windows EBUSY/respawn races
    if (fs.existsSync(PLUGIN_DEST_DIR)) {
      for (const rel of [path.join('sidecars', 'neko-cockpit', 'sidecar.json'), 'plugin.json']) {
        try { fs.rmSync(path.join(PLUGIN_DEST_DIR, rel), { force: true }); } catch {}
      }
    }
    restartRunningSidecarServer();
    sleepSync(200);
    if (fs.existsSync(PLUGIN_DEST_DIR)) {
      const rmRes = removeDirWithRetrySync(PLUGIN_DEST_DIR, {
        maxAttempts: 8,
        delayMs: 250,
        onRetry: () => restartRunningSidecarServer()
      });
      console.log('[gemini-neko-cockpit] Uninstall plugin dir removed:', rmRes);
    }

    // 4. Clean legacy ASAR patch only when app.asar actually contains HUD markers
    if (resourcesDir && fs.existsSync(path.join(resourcesDir, 'app.asar'))) {
      const asarSt = checkAsarStatus(resourcesDir);
      if (asarSt.stagedReady) {
        try { fs.rmSync(path.join(resourcesDir, 'app.asar.neko-staged'), { force: true }); } catch {}
      }
      if (asarSt.hudMainPatched || asarSt.hudPreloadPatched) {
        const res = buildPatchedAsar(resourcesDir, true);
        if (res.ok) {
          const allowKill = args.includes('--kill');
          const swap = trySwapStagedAsar(res.asarPath, res.stagedPath, allowKill);
          console.log('[gemini-neko-cockpit] Uninstall ASAR swap:', swap);
          if (swap.applied && args.includes('--relaunch')) relaunchAntigravityWindows(resourcesDir, { withCdp: false });
        }
      }
    }
    console.log('[gemini-neko-cockpit] Uninstalled cleanly.');
    return;
  }

  if (args.includes('--apply-staged')) {
    if (!resourcesDir) throw new Error('Antigravity resources directory not found');
    const asarPath = path.join(resourcesDir, 'app.asar');
    const stagedPath = path.join(resourcesDir, 'app.asar.neko-staged');
    if (!fs.existsSync(stagedPath)) {
      buildPatchedAsar(resourcesDir, false);
    }
    const swap = trySwapStagedAsar(asarPath, stagedPath, args.includes('--kill'));
    console.log('[gemini-neko-cockpit] Apply staged ASAR:', swap);
    if (!swap.applied) process.exitCode = 1;
    else if (args.includes('--relaunch')) relaunchAntigravityWindows(resourcesDir);
    return;
  }

  // Default install:
  const sidecarRes = installSidecarPlugin();
  console.log('[gemini-neko-cockpit] Sidecar plugin installed:', sidecarRes.pluginDir);
  console.log('  Sidecar pill: [反重力观察窗](sidecar://gemini-neko-cockpit/neko-cockpit/ui.html)');

  if (resourcesDir && !args.includes('--sidecar-only')) {
    const built = buildPatchedAsar(resourcesDir, false);
    if (built.ok) {
      const swap = trySwapStagedAsar(built.asarPath, built.stagedPath, args.includes('--kill'));
      if (swap.applied) {
        console.log('[gemini-neko-cockpit] Window HUD & Context Observer ASAR bridge applied!');
        if (args.includes('--relaunch')) relaunchAntigravityWindows(resourcesDir);
      } else {
        console.log('[gemini-neko-cockpit] Antigravity is running; ASAR bridge validated & staged at:');
        console.log('  ', built.stagedPath);
        console.log('  Close Antigravity and run `双击安装观察窗补丁.bat` (or `node setup.cjs --apply-staged --kill --relaunch`) to activate the Gemini catgirl widget & context observer.');
        if (args.includes('--kill')) process.exitCode = 1;
      }
    }
  }
}

main().catch((err) => {
  console.error('[gemini-neko-cockpit] Setup failed:', err);
  process.exit(1);
});
