#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { readAsarLayout, patchAsarArchive, validateAsarCandidate } = require('./src/asar_patcher');
const { planCleanup, stopSidecars, purge } = require('./src/plugin_cleanup');

const REPO_ROOT = __dirname;
const PLUGIN_ID = 'gemini-neko-cockpit';
const GEMINI_CONFIG_DIR = process.env.ANTIGRAVITY_CONFIG_DIR
  ? path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR)
  : path.join(os.homedir(), '.gemini', 'config');

const PLUGIN_DEST_DIR = path.join(GEMINI_CONFIG_DIR, 'plugins', PLUGIN_ID);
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
    const dir = path.resolve(explicitDir);
    fs.accessSync(path.join(dir, 'app.asar'), fs.constants.R_OK);
    return dir;
  }
  const candidates = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'Programs', 'antigravity', 'resources'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Antigravity', 'resources')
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

function closeTargetHost(resourcesDir) {
  if (process.platform !== 'win32' || !resourcesDir) return;
  const exe = path.join(path.dirname(resourcesDir), 'Antigravity.exe');
  const script = `$ErrorActionPreference = 'Stop'
    $target = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:NEKO_HOST_EXE })
    foreach ($p in $target) {
      if (!$p.HasExited) { taskkill.exe /PID $p.Id /T /F | Out-Null; if (!$p.WaitForExit(5000)) { throw "Host did not exit: $($p.Id)" } }
    }`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, NEKO_HOST_EXE: exe }, windowsHide: true, timeout: 20000
  });
}

function relaunchAntigravityWindows(resourcesDir) {
  if (process.platform !== 'win32' || !resourcesDir) return;
  const exe = path.join(path.dirname(resourcesDir), 'Antigravity.exe');
  if (!fs.existsSync(exe)) return;
  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch {}
}

function stripHudMarkers(text) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${esc(HUD_BEGIN)}\\r?$[\\s\\S]*?^${esc(HUD_END)}\\r?$`, 'gm');
  const cleaned = text.replace(re, block => {
    if (block.indexOf(HUD_BEGIN, HUD_BEGIN.length) !== -1) throw new Error('Nested HUD markers; archive unchanged');
    return '';
  });
  if (cleaned.includes(HUD_BEGIN) || cleaned.includes(HUD_END)) throw new Error('Incomplete HUD markers; archive unchanged');
  return cleaned;
}

function installSidecarPlugin() {
  const nodeBin = resolveNodeExecutable();
  fs.mkdirSync(SIDECAR_DEST_DIR, { recursive: true });
  fs.mkdirSync(ASSETS_DEST_DIR, { recursive: true });
  fs.mkdirSync(SKILL_DEST_DIR, { recursive: true });

  fs.copyFileSync(path.join(REPO_ROOT, 'plugin.json'), path.join(PLUGIN_DEST_DIR, 'plugin.json'));
  if (fs.existsSync(path.join(REPO_ROOT, 'README.md'))) {
    fs.copyFileSync(path.join(REPO_ROOT, 'README.md'), path.join(PLUGIN_DEST_DIR, 'README.md'));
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
  sidecarManifest.args = [path.join(SIDECAR_DEST_DIR, 'server.cjs')];
  fs.writeFileSync(
    path.join(SIDECAR_DEST_DIR, 'sidecar.json'),
    JSON.stringify(sidecarManifest, null, 2) + '\n',
    'utf8'
  );

  for (const filename of ['server.cjs', 'ui.html']) {
    fs.copyFileSync(
      path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', filename),
      path.join(SIDECAR_DEST_DIR, filename)
    );
  }

  return { nodeBin, pluginDir: PLUGIN_DEST_DIR, sidecarDir: SIDECAR_DEST_DIR };
}

const HUD_FILES = ['dist/main.js', 'dist/preload.js'];

function inspectHud(asarPath) {
  const { files } = readAsarLayout(asarPath);
  return HUD_FILES.map(name => {
    const body = files.get(name)?.body;
    if (!body) throw new Error(`Cannot verify ${name} in ${asarPath}`);
    const text = body.toString('utf8');
    stripHudMarkers(text); // Never interpret an unmatched marker as a clean host.
    return text.includes(HUD_BEGIN);
  });
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function buildPatchedAsar(resourcesDir, stripOnly = false) {
  const asarPath = path.join(resourcesDir, 'app.asar');
  const stagedPath = path.join(resourcesDir, 'app.asar.neko-staged');
  const nekoBakPath = path.join(resourcesDir, 'app.asar.neko.bak');
  const zhBakPath = path.join(resourcesDir, 'app.asar.bak');

  if (!fs.existsSync(asarPath)) {
    return { ok: false, error: `app.asar not found in ${resourcesDir}` };
  }

  const buildDir = fs.mkdtempSync(path.join(resourcesDir, '.neko-hud-build-'));
  try {
    const sourceCopy = path.join(buildDir, 'source.asar');
    fs.copyFileSync(asarPath, sourceCopy);
    if (!stripOnly && !fs.existsSync(nekoBakPath) && !fs.existsSync(zhBakPath)) {
      fs.copyFileSync(sourceCopy, nekoBakPath, fs.constants.COPYFILE_EXCL);
    }
    const candidatePath = path.join(buildDir, 'candidate.asar');

    const modifierMap = new Map(HUD_FILES.map((name, i) => [name, orig => {
      const clean = stripHudMarkers(orig);
      if (stripOnly) return clean;
      const script = ['main_bridge.js', 'preload_hud.js'][i];
      return clean.trimEnd() + '\n\n' + fs.readFileSync(path.join(REPO_ROOT, 'hud', script), 'utf8').trim() + '\n';
    }]));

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

    if (!inspectHud(candidatePath).every(patched => patched === !stripOnly)) throw new Error('Candidate HUD verification failed');
    const metadata = { source: sha256(sourceCopy), candidate: sha256(candidatePath), action: stripOnly ? 'remove' : 'install' };
    fs.writeFileSync(path.join(buildDir, 'stage.json'), JSON.stringify(metadata));
    fs.renameSync(candidatePath, stagedPath);
    fs.renameSync(path.join(buildDir, 'stage.json'), stagedPath + '.json');
    return { ok: true, asarPath, stagedPath };
  } finally {
    try {
      fs.rmSync(buildDir, { recursive: true, force: true });
    } catch {}
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function trySwapStagedAsar(asarPath, stagedPath, retry) {
  if (!fs.existsSync(stagedPath)) return { applied: false, reason: 'No staged asar' };
  const meta = JSON.parse(fs.readFileSync(stagedPath + '.json', 'utf8'));
  if (!['install', 'remove'].includes(meta.action) || sha256(stagedPath) !== meta.candidate) {
    throw new Error('Invalid staged ASAR. Rerun the original install or uninstall command.');
  }
  const maxAttempts = retry ? 20 : 1;
  const retryDelayMs = 150;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (sha256(asarPath) !== meta.source) throw new Error('Host app.asar changed. Rebuild the patch against this installation.');
      fs.renameSync(stagedPath, asarPath);
      break;
    } catch (err) {
      const code = err && err.code;
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (attempt < maxAttempts && retryable) {
        sleepSync(retryDelayMs);
        continue;
      }
      if (!retryable) throw err;
      return { applied: false, reason: `${code}: ${asarPath}`, locked: true };
    }
  }
  if (!inspectHud(asarPath).every(patched => patched === (meta.action === 'install'))) throw new Error(`HUD verification failed: ${asarPath}`);
  fs.rmSync(stagedPath + '.json', { force: true });
  return { applied: true };
}

function checkAsarStatus(resourcesDir) {
  const out = {
    resourcesDir: resourcesDir || '',
    asarExists: false,
    hudMainPatched: false,
    hudPreloadPatched: false,
    zhLocalizationIntact: false,
    stagedReady: false
  };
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
    if (mainFile && mainFile.body) {
      out.hudMainPatched = mainFile.body.includes(Buffer.from(HUD_BEGIN, 'utf8'));
    }
    if (preloadFile && preloadFile.body) {
      out.hudPreloadPatched = preloadFile.body.includes(Buffer.from(HUD_BEGIN, 'utf8'));
      out.zhLocalizationIntact = preloadFile.body.includes(Buffer.from('AG_ZH_BEGIN:engine', 'utf8'));
    }
  } catch (err) {
    out.hudMainPatched = out.hudPreloadPatched = out.zhLocalizationIntact = null;
    out.error = `${asarPath}: ${err.message}`;
  }
  return out;
}

function checkStatus(resourcesDir) {
  const pluginOk = fs.existsSync(path.join(PLUGIN_DEST_DIR, 'plugin.json'));
  const sidecarOk =
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'sidecar.json')) &&
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'server.cjs')) &&
    fs.existsSync(path.join(SIDECAR_DEST_DIR, 'ui.html'));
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

  const report = {
    platform: process.platform,
    configDir: GEMINI_CONFIG_DIR,
    pluginInstalled: pluginOk,
    sidecarInstalled: sidecarOk,
    assetsInstalled: assetsOk,
    skillInstalled: skillOk,
    asarStatus
  };
  console.log(JSON.stringify(report, null, 2));
  if (!pluginOk || !sidecarOk || !assetsOk || !skillOk || asarStatus.error) process.exitCode = 1;
}

async function runDoctor(args, resourcesDir) {
  const { AgyCockpitServer } = require('./sidecars/neko-cockpit/server.cjs');
  const localSrv = new AgyCockpitServer();
  localSrv.refreshProjectsRegistry(true);
  localSrv.refreshIndex({ force: true });
  const diag = await localSrv.runDiagnostics({ refresh: true, offlineMode: true });
  const asarStatus = checkAsarStatus(resourcesDir);

  const contracts = [
    {
      id: 'neko_plugin_files',
      title: 'Antigravity Observer & Gemini Catgirl Widget Assets Sync',
      status:
        fs.existsSync(path.join(PLUGIN_DEST_DIR, 'plugin.json')) &&
        fs.existsSync(path.join(SIDECAR_DEST_DIR, 'server.cjs')) &&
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
      title: 'In-Window Context Observer & Input Stats Bar ASAR Bridge',
      status: asarStatus.hudMainPatched && asarStatus.hudPreloadPatched ? 'pass' : (asarStatus.stagedReady ? 'warn' : 'fail'),
      detail: asarStatus.hudMainPatched && asarStatus.hudPreloadPatched
        ? `Patched inside app.asar (AG_ZH intact: ${asarStatus.zhLocalizationIntact})`
        : (asarStatus.stagedReady
            ? 'Candidate ASAR staged; run 双击安装观察窗补丁.bat while Antigravity is closed to apply.'
            : 'ASAR bridge not installed yet.')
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
  if (args.some(arg => ['--uninstall-hud', '--uninstall-plugin', '--sidecar-only'].includes(arg))) {
    throw new Error('已取消独立组件操作：安装请运行 双击安装观察窗补丁.bat，完整卸载请运行 双击卸载观察窗补丁.bat。');
  }
  const idxDir = args.indexOf('--install-dir');
  if (idxDir >= 0 && (!args[idxDir + 1] || args[idxDir + 1].startsWith('--'))) throw new Error('--install-dir requires a resources directory');
  const explicitDir = idxDir !== -1 ? args[idxDir + 1] : '';
  const resourcesDir = resolveAntigravityResourcesDir(explicitDir);

  if (args.includes('--check')) {
    checkStatus(resourcesDir);
    return;
  }

  if (args.includes('--doctor')) {
    await runDoctor(args, resourcesDir);
    return;
  }

  if (args.includes('--uninstall')) {
    if (!resourcesDir) throw new Error('Host app.asar not found. Use --install-dir "<Antigravity resources>". Plugin files unchanged.');
    const cleanup = planCleanup(GEMINI_CONFIG_DIR);
    if (args.includes('--kill')) closeTargetHost(resourcesDir);
    const asarPath = path.join(resourcesDir, 'app.asar');
    if (inspectHud(asarPath).some(Boolean)) {
      const built = buildPatchedAsar(resourcesDir, true);
      if (!built.ok) throw new Error(built.error);
      const swap = trySwapStagedAsar(asarPath, built.stagedPath, args.includes('--kill'));
      if (!swap.applied) throw new Error(`HUD uninstall failed: ${swap.reason}. Plugin files unchanged.`);
    }
    // Discard pending installs, including old versions without stage metadata.
    fs.rmSync(asarPath + '.neko-staged', { force: true });
    fs.rmSync(asarPath + '.neko-staged.json', { force: true });
    console.log(`[HUD] Verified: no HUD in main or preload: ${asarPath}`);
    if (args.includes('--kill')) stopSidecars(cleanup.plugin);
    purge(cleanup);
    console.log(`[Plugin] Verified removed: ${cleanup.plugin} and plugin-owned Sidecar data.`);
    if (args.includes('--relaunch')) relaunchAntigravityWindows(resourcesDir);
    return;
  }

  if (args.includes('--apply-staged')) {
    if (!resourcesDir) throw new Error('Antigravity resources directory not found');
    const asarPath = path.join(resourcesDir, 'app.asar');
    const stagedPath = path.join(resourcesDir, 'app.asar.neko-staged');
    if (!fs.existsSync(stagedPath) || !fs.existsSync(stagedPath + '.json')) throw new Error('No verified staged patch. Rerun the intended install or uninstall command.');
    if (args.includes('--kill')) closeTargetHost(resourcesDir);
    const swap = trySwapStagedAsar(asarPath, stagedPath, args.includes('--kill'));
    console.log('[gemini-neko-cockpit] Apply staged ASAR:', swap);
    if (!swap.applied) process.exitCode = 1;
    else if (args.includes('--relaunch')) relaunchAntigravityWindows(resourcesDir);
    return;
  }

  // Default install:
  if (!resourcesDir) throw new Error('Host not found. Use --install-dir "<Antigravity resources>".');
  if (args.includes('--kill')) closeTargetHost(resourcesDir);
  const sidecarRes = installSidecarPlugin();
  console.log('[gemini-neko-cockpit] Sidecar plugin installed:', sidecarRes.pluginDir);
  console.log('  Sidecar pill: [反重力观察窗](sidecar://gemini-neko-cockpit/neko-cockpit/ui.html)');

  {
    const built = buildPatchedAsar(resourcesDir, false);
    if (built.ok) {
      const swap = trySwapStagedAsar(built.asarPath, built.stagedPath, args.includes('--kill'));
      if (swap.applied) {
        console.log('[gemini-neko-cockpit] Window HUD & Context Observer ASAR bridge applied!');
        if (args.includes('--relaunch')) relaunchAntigravityWindows(resourcesDir);
      } else {
        console.log('[gemini-neko-cockpit] ASAR swap failed:', swap.reason, '; validated patch staged at:');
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
