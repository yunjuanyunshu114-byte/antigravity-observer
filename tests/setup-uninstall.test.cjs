'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { readAsarLayout, validateAsarCandidate } = require('../src/asar_patcher');

const setup = path.resolve(__dirname, '../setup.cjs');
const files = ['dist/main.js', 'dist/preload.js'];
const begin = '// ===== GEMINI_NEKO_HUD_BEGIN =====';
const end = '// ===== GEMINI_NEKO_HUD_END =====';
const host = 'void 0;\n// AG_ZH_BEGIN:engine\n';

function archive(file, main = host, preload = host) {
  const contents = [main, preload, 'untouched'];
  let offset = 0;
  const [m, p, a] = contents.map(s => { const size = Buffer.byteLength(s); const e = { size, offset: String(offset) }; offset += size; return e; });
  const json = Buffer.from(JSON.stringify({ files: { dist: { files: { 'main.js': m, 'preload.js': p } }, other: a } }));
  const n = Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(16 + n);
  [4, n + 8, n + 4, json.length].forEach((v, i) => header.writeUInt32LE(v, i * 4));
  json.copy(header, 16);
  fs.writeFileSync(file, Buffer.concat([header, ...contents.map(s => Buffer.from(s))]));
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observer-fixture-'));
  // Only remove the newly allocated fixture, never a host or configured install path.
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(root), /^observer-fixture-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const resources = path.join(root, 'resources');
  fs.mkdirSync(resources);
  const asar = path.join(resources, 'app.asar');
  archive(asar);
  const config = path.join(root, 'config');
  const appData = path.join(root, 'app-data');
  const plugin = path.join(config, 'plugins', 'gemini-neko-cockpit');
  const invoke = (args, env = {}) => {
    assert(!args.includes('--kill') && !args.includes('--relaunch'));
    const r = spawnSync(process.execPath, [setup, '--install-dir', resources, ...args], { encoding: 'utf8', env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root, ANTIGRAVITY_EXECUTABLE_DATA_DIR: '', ANTIGRAVITY_CONFIG_DIR: config, ANTIGRAVITY_APP_DATA_DIR: appData, ...env } });
    if (r.error) throw r.error;
    return r;
  };
  const run = (...args) => invoke(args);
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); };
  const exists = name => fs.existsSync(path.join(plugin, name));
  const hasHud = () => files.map(f => readAsarLayout(asar).files.get(f).body.includes(begin));
  return { root, asar, plugin, exists, hasHud, run, ok, invoke };
}

test('one uninstall removes HUD, plugin and private caches; preserves backups, chats and neighbors', t => {
  const f = fixture(t);
  f.ok();
  assert.deepEqual(f.hasHud(), [true, true]);
  fs.writeFileSync(path.join(f.plugin, 'hud_prefs.json'), '{}');
  const cache = path.join(f.root, 'app-data', 'sidecar_data', 'gemini-neko-cockpit', 'neko-cockpit', 'data');
  const fallback = path.join(f.root, 'gemini', 'antigravity', 'sidecar_data', 'gemini-neko-cockpit');
  const neighbor = path.join(f.root, 'app-data', 'sidecar_data', 'other');
  const chats = path.join(f.root, 'app-data', 'brain', 'test');
  for (const dir of [cache, fallback, neighbor, chats]) { fs.mkdirSync(dir, {recursive:true}); fs.writeFileSync(path.join(dir, 'fixture'), 'keep'); }
  fs.writeFileSync(path.join(cache, 'archived.json'), '{}');
  fs.writeFileSync(path.join(f.plugin, 'daily_tokens_cache.json'), '{}');
  f.ok('--uninstall');
  assert.deepEqual(f.hasHud(), [false, false]);
  for (const dir of [f.plugin, cache, fallback]) assert.ok(!fs.existsSync(dir));
  for (const dir of [neighbor, chats]) assert.equal(fs.readFileSync(path.join(dir, 'fixture'), 'utf8'), 'keep');
  for (const name of files) assert.ok(readAsarLayout(f.asar).files.get(name).body.includes('AG_ZH_BEGIN:engine'));
  const before = fs.readFileSync(f.asar);
  f.ok('--uninstall');
  assert.deepEqual(fs.readFileSync(f.asar), before);
  assert.ok(!f.exists('plugin.json') && !f.exists('assets/frames/idle.webp') && !f.exists('skills/gemini-neko-cockpit/SKILL.md'));
  const backup = path.join(f.root, 'config', 'plugin-backups', 'gemini-neko-cockpit');
  assert.deepEqual(fs.readdirSync(path.join(backup, fs.readdirSync(backup)[0])), ['hud_prefs.json']);
});

test('obsolete partial operations fail rather than removing only part of the plugin', t => {
  const f = fixture(t);
  f.ok();
  const before = fs.readFileSync(f.asar);
  for (const flag of ['--uninstall-plugin', '--uninstall-hud', '--sidecar-only']) assert.notEqual(f.run(flag).status, 0);
  assert.deepEqual(fs.readFileSync(f.asar), before);
  assert.ok(f.exists('plugin.json') && f.exists('sidecars/neko-cockpit/server.cjs'));
  assert.ok(f.exists('assets/frames/idle.webp') && f.exists('assets/sounds/review_alert.wav'));
  f.ok('--uninstall');
  f.ok('--uninstall');
  assert.deepEqual(f.hasHud(), [false, false]);
  assert.ok(!f.exists('assets/frames/idle.webp'));
});

test('repair partial old uninstall with missing assets and just one injected script', t => {
  const f = fixture(t);
  archive(f.asar, host, host + begin + '\nvoid 0;\n' + end + '\n');
  f.ok('--uninstall');
  assert.deepEqual(f.hasHud(), [false, false]);
  assert.equal(readAsarLayout(f.asar).files.get(files[0]).body.toString(), host);
});

test('failed HUD verification or missing host cannot delete the plugin', t => {
  const f = fixture(t);
  f.ok();
  archive(f.asar, host + begin + '\n', host);
  assert.notEqual(f.run('--uninstall').status, 0);
  assert.ok(f.exists('plugin.json') && f.exists('assets/frames/idle.webp'));
  fs.unlinkSync(f.asar);
  assert.notEqual(f.run('--uninstall').status, 0);
  assert.ok(f.exists('plugin.json'));
});

test('old, mismatched and cancelled stages cannot overwrite the host', t => {
  const f = fixture(t);
  const stage = f.asar + '.neko-staged';
  fs.copyFileSync(f.asar, stage);
  assert.notEqual(f.run('--apply-staged').status, 0);
  const sha = require('node:crypto').createHash('sha256').update(fs.readFileSync(stage)).digest('hex');
  fs.writeFileSync(stage + '.json', JSON.stringify({source: 'old', candidate: sha, action: 'install'}));
  assert.notEqual(f.run('--apply-staged').status, 0);
  f.ok('--uninstall');
  assert.ok(!fs.existsSync(stage) && !fs.existsSync(stage + '.json'));
  assert.notEqual(f.run('--apply-staged').status, 0);
  assert.deepEqual(f.hasHud(), [false, false]);
});

test('a locked host does not remove Sidecar files; retry completes the uninstall', t => {
  const f = fixture(t);
  f.ok();
  const before = fs.readFileSync(f.asar);
  const shim = path.join(f.root, 'simulate-lock.cjs');
  fs.writeFileSync(shim, `const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      if (dest === process.env.FIXTURE_ASAR) throw Object.assign(new Error('locked fixture'), {code:'EBUSY'});
      return rename(src, dest);
    };`);
  const r = f.invoke(['--uninstall'], { NODE_OPTIONS: '--require ' + JSON.stringify(shim.replace(/\\/g, '/')), FIXTURE_ASAR: f.asar });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /HUD uninstall failed: EBUSY/);
  assert.deepEqual(fs.readFileSync(f.asar), before);
  assert.ok(f.exists('plugin.json') && f.exists('assets/frames/idle.webp'));
  f.ok('--uninstall');
  assert.deepEqual(f.hasHud(), [false, false]);
  assert.ok(!f.exists('plugin.json'));
});

test('strip a copy of the explicitly provided installed archive', { skip: !process.env.OBSERVER_TEST_ASAR }, t => {
  const f = fixture(t);
  fs.copyFileSync(process.env.OBSERVER_TEST_ASAR, f.asar);
  f.ok('--uninstall');
  assert.deepEqual(f.hasHud(), [false, false]);
  validateAsarCandidate(process.env.OBSERVER_TEST_ASAR, f.asar, files);
});

test('Windows: release orphaned legacy CWD locks without stopping a neighboring server.cjs', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t);
  f.ok();
  const sidecar = path.join(f.plugin, 'sidecars', 'neko-cockpit');
  const other = path.join(f.root, 'neighbor');
  fs.mkdirSync(other);
  const worker = 'process.send("ready");setInterval(() => {}, 60000)';
  for (const dir of [other, sidecar]) fs.writeFileSync(path.join(dir, 'server.cjs'), worker);
  const children = [];
  try {
    for (const dir of [other, sidecar, sidecar]) {
      const child = spawn(process.execPath, ['server.cjs'], { cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      children.push(child);
      await new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('worker exited before ready'))); });
    }
    // Both old processes have the same script name as the unrelated process. No PID pointer remains.
    fs.unlinkSync(path.join(sidecar, 'server.cjs'));
    assert.throws(() => fs.rmdirSync(sidecar), /EPERM|EBUSY|ENOTEMPTY/);
    require('../src/plugin_cleanup').stopSidecars(f.plugin);
    f.ok('--uninstall');
    assert.ok(!fs.existsSync(f.plugin));
    assert.doesNotThrow(() => process.kill(children[0].pid, 0));
  } finally {
    await Promise.all(children.map(child => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve); child.kill();
    })));
  }
});
