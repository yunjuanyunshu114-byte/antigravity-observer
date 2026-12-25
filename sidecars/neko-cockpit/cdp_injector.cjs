'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const BLOCKED_TARGET_PROTOCOLS = new Set([
  'devtools:',
  'chrome:',
  'chrome-extension:',
  'chrome-error:',
  'edge:',
  'about:',
  'data:',
  'blob:',
  'javascript:',
  'view-source:'
]);
const ALLOWED_LOCAL_PROTOCOLS = new Set(['file:', 'vscode-file:', 'antigravity:']);
const DEFAULT_POLL_INTERVAL_MS = 2500;
const STEADY_POLL_INTERVAL_MS = 10000;
const PROCESS_SCAN_COOLDOWN_MS = 15000;
const SHORTCUT_AUTO_CHECK_COOLDOWN_MS = 10 * 60 * 1000;
const NON_HOST_CACHE_TTL_MS = 30000;
const MAX_WS_RX_FRAME_BYTES = 32 * 1024 * 1024;
const ASAR_HUD_BEGIN_MARKER = Buffer.from('// ===== GEMINI_NEKO_HUD_BEGIN =====', 'utf8');
const ASAR_HUB_MAIN_MARKER = Buffer.from('AG_PLUGIN_HUB_MAIN_BEGIN', 'utf8');
const ASAR_HUB_PRELOAD_MARKER = Buffer.from('AG_PLUGIN_HUB_PRELOAD_BEGIN', 'utf8');
const ASAR_MISS_COOLDOWN_MS = 10000;
const MAX_ASAR_ENTRY_INSPECT_BYTES = 32 * 1024 * 1024;

function parseValidTcpPort(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const str = String(value).trim();
  if (!/^\d{1,5}$/.test(str)) return null;
  const num = Number(str);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : null;
}

function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').trim().toLowerCase());
}

function normalizeConnectHost(hostname) {
  const h = String(hostname || '').trim();
  if (h.startsWith('[') && h.endsWith(']')) return h.slice(1, -1);
  return h;
}

function writeJsonAtomicSync(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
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

function parseLoopbackWsUrl(wsUrl) {
  let urlObj;
  try {
    urlObj = new URL(String(wsUrl || ''));
  } catch {
    throw new Error('Refusing invalid CDP WebSocket URL');
  }
  const port = parseValidTcpPort(urlObj.port);
  if (
    urlObj.protocol !== 'ws:' ||
    !isLoopbackHostname(urlObj.hostname) ||
    port === null ||
    urlObj.username ||
    urlObj.password
  ) {
    throw new Error('Refusing non-loopback CDP WebSocket URL');
  }
  return {
    urlObj,
    host: normalizeConnectHost(urlObj.hostname),
    port,
    path: `${urlObj.pathname}${urlObj.search || ''}`
  };
}

function cdpHttpGetJson({ host = '127.0.0.1', port, path: reqPath = '/json/list', timeoutMs = 1200 } = {}) {
  const cleanPort = parseValidTcpPort(port);
  if (!isLoopbackHostname(host) || cleanPort === null) {
    return Promise.reject(new Error('Refusing non-loopback CDP HTTP endpoint'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const req = http.request({
      hostname: normalizeConnectHost(host),
      port: cleanPort,
      path: reqPath,
      method: 'GET',
      headers: { Accept: 'application/json', Connection: 'close' }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (res.statusCode !== 200) {
          finish(new Error(`CDP HTTP ${res.statusCode}`));
          return;
        }
        try {
          finish(null, raw ? JSON.parse(raw) : null);
        } catch {
          finish(new Error('Invalid CDP JSON response'));
        }
      });
      res.on('error', (err) => finish(err));
    });
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish(new Error('CDP HTTP timeout'));
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (err) => finish(err));
    req.end();
  });
}

function encodeWsClientFrame(opcode, payloadInput) {
  const payload = Buffer.isBuffer(payloadInput)
    ? payloadInput
    : Buffer.from(String(payloadInput || ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function cdpEvaluate(wsUrl, expression, timeoutMs = 3500) {
  let target;
  try {
    target = parseLoopbackWsUrl(wsUrl);
  } catch (err) {
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    const reqId = 1;
    const secKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(secKey + WS_GUID).digest('base64');

    let settled = false;
    let activeSocket = null;
    let rxBuf = Buffer.alloc(0);
    let fragChunks = [];

    const cleanupSocket = (sendClose) => {
      const sock = activeSocket;
      activeSocket = null;
      if (!sock) return;
      if (sendClose && !sock.destroyed && sock.writable) {
        try {
          sock.write(encodeWsClientFrame(0x8, Buffer.alloc(0)), () => {
            try { sock.end(); } catch {}
            try { sock.destroy(); } catch {}
          });
          setTimeout(() => {
            try { if (!sock.destroyed) sock.destroy(); } catch {}
          }, 50).unref?.();
          return;
        } catch {}
      }
      try { sock.destroy(); } catch {}
    };

    const settle = (err, value, sendClose = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSocket(sendClose);
      if (err) reject(err);
      else resolve(value);
    };

    const req = http.request({
      hostname: target.host,
      port: target.port,
      path: target.path,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': secKey
      }
    });

    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      settle(new Error('CDP WebSocket evaluation timeout'));
    }, timeoutMs);
    timer.unref?.();

    const processIncoming = (chunk) => {
      if (settled) return;
      if (chunk && chunk.length > 0) {
        rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : Buffer.from(chunk);
      }

      while (rxBuf.length >= 2 && !settled) {
        const b0 = rxBuf[0];
        const b1 = rxBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const isMasked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) break;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) break;
          const bigLen = rxBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_RX_FRAME_BYTES)) {
            settle(new Error('CDP WebSocket frame exceeds size limit'));
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        const totalNeeded = offset + (isMasked ? 4 : 0) + payloadLen;
        if (rxBuf.length < totalNeeded) break;

        let frameData;
        if (isMasked) {
          const maskKey = rxBuf.subarray(offset, offset + 4);
          offset += 4;
          frameData = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) {
            frameData[i] = rxBuf[offset + i] ^ maskKey[i & 3];
          }
        } else {
          frameData = Buffer.from(rxBuf.subarray(offset, offset + payloadLen));
        }
        rxBuf = rxBuf.subarray(offset + payloadLen);

        if (opcode === 0x9) {
          // Ping -> immediate masked Pong (preserve fragChunks for ongoing data frame)
          if (activeSocket && !activeSocket.destroyed && activeSocket.writable) {
            try {
              activeSocket.write(encodeWsClientFrame(0xA, frameData));
            } catch {}
          }
          continue;
        }
        if (opcode === 0xA) {
          // Pong
          continue;
        }
        if (opcode === 0x8) {
          // Close
          settle(new Error('CDP WebSocket closed before response'));
          return;
        }
        if (opcode === 0x1 || opcode === 0x0) {
          fragChunks.push(frameData);
          if (fin) {
            const text = Buffer.concat(fragChunks).toString('utf8');
            fragChunks = [];
            let msg = null;
            try {
              msg = JSON.parse(text);
            } catch {
              continue;
            }
            if (!msg || msg.id !== reqId) continue;
            if (msg.error) {
              settle(new Error(msg.error.message || 'CDP RPC error'), undefined, true);
              return;
            }
            const ex = msg.result && msg.result.exceptionDetails;
            if (ex) {
              const desc =
                (ex.exception && (ex.exception.description || ex.exception.value)) ||
                ex.text ||
                'CDP Runtime.evaluate exception';
              settle(new Error(String(desc)), undefined, true);
              return;
            }
            const val = msg.result && msg.result.result ? msg.result.result.value : undefined;
            settle(null, val, true);
            return;
          }
        }
      }
    };

    req.on('response', (res) => {
      try { res.resume(); } catch {}
      settle(new Error(`CDP WebSocket upgrade rejected (HTTP ${res.statusCode})`));
    });

    req.on('upgrade', (res, socket, head) => {
      activeSocket = socket;
      const accept = String(res.headers['sec-websocket-accept'] || '').trim();
      if (res.statusCode !== 101 || accept !== expectedAccept) {
        settle(new Error('Invalid CDP WebSocket upgrade handshake'));
        return;
      }
      try { socket.setNoDelay(true); } catch {}
      socket.on('data', processIncoming);
      socket.on('error', (err) => settle(err));
      socket.on('close', () => {
        if (!settled) settle(new Error('CDP WebSocket socket closed unexpectedly'));
      });

      const rpcPayload = JSON.stringify({
        id: reqId,
        method: 'Runtime.evaluate',
        params: {
          expression: String(expression || ''),
          returnByValue: true,
          awaitPromise: true
        }
      });
      try {
        socket.write(encodeWsClientFrame(0x1, Buffer.from(rpcPayload, 'utf8')));
      } catch (err) {
        settle(err);
        return;
      }
      if (head && head.length > 0) {
        processIncoming(head);
      }
    });

    req.on('error', (err) => settle(err));
    req.end();
  });
}

// ---- Three-tier CDP Port Discovery Helpers ----

function getDevToolsActivePortCandidates(opts = {}) {
  if (Array.isArray(opts.devToolsActivePortPaths) && opts.devToolsActivePortPaths.length > 0) {
    return [...new Set(opts.devToolsActivePortPaths.filter((p) => typeof p === 'string' && p.trim()))];
  }
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const home = opts.homeDir || env.HOME || env.USERPROFILE || os.homedir();
  const candidates = [];

  if (Array.isArray(opts.extraUserDataDirs)) {
    for (const dir of opts.extraUserDataDirs) {
      if (typeof dir === 'string' && dir.trim()) {
        candidates.push(path.join(dir.trim(), 'DevToolsActivePort'));
      }
    }
  }

  if (platform === 'win32') {
    if (env.APPDATA) {
      candidates.push(path.join(env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
      candidates.push(path.join(env.APPDATA, 'Antigravity - Insiders', 'DevToolsActivePort'));
    }
    if (env.LOCALAPPDATA) {
      candidates.push(path.join(env.LOCALAPPDATA, 'Antigravity', 'DevToolsActivePort'));
      candidates.push(path.join(env.LOCALAPPDATA, 'Antigravity - Insiders', 'DevToolsActivePort'));
    }
  } else if (platform === 'darwin') {
    if (home) {
      candidates.push(path.join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
      candidates.push(path.join(home, 'Library', 'Application Support', 'Antigravity - Insiders', 'DevToolsActivePort'));
      candidates.push(path.join(home, 'Library', 'Application Support', 'antigravity', 'DevToolsActivePort'));
    }
  } else {
    if (env.XDG_CONFIG_HOME) {
      candidates.push(path.join(env.XDG_CONFIG_HOME, 'Antigravity', 'DevToolsActivePort'));
      candidates.push(path.join(env.XDG_CONFIG_HOME, 'antigravity', 'DevToolsActivePort'));
    }
    if (home) {
      candidates.push(path.join(home, '.config', 'Antigravity', 'DevToolsActivePort'));
      candidates.push(path.join(home, '.config', 'antigravity', 'DevToolsActivePort'));
      candidates.push(path.join(home, 'snap', 'antigravity', 'current', '.config', 'Antigravity', 'DevToolsActivePort'));
      candidates.push(path.join(home, '.var', 'app', 'com.google.antigravity', 'config', 'Antigravity', 'DevToolsActivePort'));
    }
  }

  return [...new Set(candidates)];
}

function readDevToolsActivePortEntries(opts = {}) {
  const existsFn = typeof opts.existsSyncFn === 'function' ? opts.existsSyncFn : fs.existsSync;
  const readFn = typeof opts.readFileSyncFn === 'function' ? opts.readFileSyncFn : fs.readFileSync;
  const files = getDevToolsActivePortCandidates(opts);
  const out = [];
  const seenPorts = new Set();
  for (const filePath of files) {
    try {
      if (!existsFn(filePath)) continue;
      const lines = String(readFn(filePath, 'utf8') || '').trim().split(/\r?\n/);
      const port = parseValidTcpPort(lines[0]);
      if (port === null || seenPorts.has(port)) continue;
      seenPorts.add(port);
      out.push({ port, wsPath: String(lines[1] || '').trim(), source: 'devtools_active_port', filePath });
    } catch {}
  }
  return out;
}

function parseHostPortEndpoint(rawEndpoint) {
  const ep = String(rawEndpoint || '').trim();
  if (!ep) return null;
  let host = '';
  let portStr = '';
  if (ep.startsWith('[')) {
    const endIdx = ep.indexOf(']:');
    if (endIdx < 0) return null;
    host = ep.slice(1, endIdx);
    portStr = ep.slice(endIdx + 2);
  } else {
    const colonIdx = ep.lastIndexOf(':');
    if (colonIdx < 0) return null;
    host = ep.slice(0, colonIdx);
    portStr = ep.slice(colonIdx + 1);
  }
  const cleanHost = host.replace(/%.*$/, '').toLowerCase();
  const isLoopback = cleanHost === '127.0.0.1' || cleanHost === '::1' || cleanHost === 'localhost';
  const isWildcard = cleanHost === '0.0.0.0' || cleanHost === '*' || cleanHost === '::' || cleanHost === '';
  if (!isLoopback && !isWildcard) return null;
  const port = parseValidTcpPort(portStr);
  if (port === null) return null;
  return { port, priority: isLoopback ? 0 : 1 };
}

function parseWindowsTasklistPids(csvText) {
  const pids = new Set();
  const lines = String(csvText || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^"([^"]+)","(\d+)"/);
    if (!m) continue;
    const imageName = m[1].trim();
    const pid = Number(m[2]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (/^antigravity(?:\s*-\s*insiders)?\.exe$/i.test(imageName)) {
      pids.add(pid);
    }
  }
  return pids;
}

function parseWindowsNetstatListeningPorts(netstatText, pidSet, priorityPid = 0) {
  const targetPids = pidSet instanceof Set ? pidSet : new Set(Array.isArray(pidSet) ? pidSet.map(Number) : []);
  if (targetPids.size === 0) return [];
  const hits = [];
  const lines = String(netstatText || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !/^TCP\s+/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const state = parts[3].toUpperCase();
    if (state !== 'LISTENING') continue;
    const pid = Number(parts[4]);
    if (!targetPids.has(pid)) continue;
    const ep = parseHostPortEndpoint(parts[1]);
    if (!ep) continue;
    hits.push({
      port: ep.port,
      priority: (priorityPid && pid === priorityPid ? 0 : 2) + ep.priority
    });
  }
  hits.sort((a, b) => a.priority - b.priority);
  const out = [];
  const seen = new Set();
  for (const h of hits) {
    if (seen.has(h.port)) continue;
    seen.add(h.port);
    out.push(h.port);
  }
  return out;
}

function isElectronHelperProcess(rawCmdline) {
  const normalized = String(rawCmdline || '').replace(/\0/g, ' ');
  return /--type=(?:renderer|gpu-process|utility|zygote|crashpad-handler|broker|ppapi)\b/i.test(normalized);
}

function isAntigravityProcessCmdline(rawCmdline) {
  const normalized = String(rawCmdline || '').replace(/\0/g, ' ').trim();
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  if (/(?:neko-cockpit|\bps\s+-|\bss\s+-|\blsof\s+-|\bgrep\b|\brg\b)/.test(lower)) return false;
  return /(?:^|[\\/\s"'])antigravity(?:\.app|\.exe|\b)/i.test(lower) ||
    (lower.includes('electron') && lower.includes('antigravity'));
}

function extractFlagFromCmdline(rawCmdline, flagName) {
  const normalized = String(rawCmdline || '').replace(/\0/g, ' ');
  const reEq = new RegExp(`(?:^|\\s)${flagName}=("([^"]+)"|'([^']+)'|([^\\s]+))`);
  const mEq = normalized.match(reEq);
  if (mEq) return (mEq[2] || mEq[3] || mEq[4] || '').trim();
  const reSp = new RegExp(`(?:^|\\s)${flagName}\\s+("([^"]+)"|'([^']+)'|([^\\s]+))`);
  const mSp = normalized.match(reSp);
  if (mSp) return (mSp[2] || mSp[3] || mSp[4] || '').trim();
  return '';
}

function parsePsProcessListOutput(psOutput) {
  const out = [];
  const lines = String(psOutput || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const cmdline = m[2].trim();
    if (!isAntigravityProcessCmdline(cmdline)) continue;
    out.push({
      pid,
      cmdline,
      isHelper: isElectronHelperProcess(cmdline),
      debugPort: parseValidTcpPort(extractFlagFromCmdline(cmdline, '--remote-debugging-port')),
      userDataDir: extractFlagFromCmdline(cmdline, '--user-data-dir')
    });
  }
  return out;
}

function parseListeningPortsFromSs(ssOutput, targetPids = []) {
  const pidSet = targetPids instanceof Set ? targetPids : new Set((Array.isArray(targetPids) ? targetPids : []).map(Number));
  const hasPids = pidSet.size > 0;
  const hits = [];
  const lines = String(ssOutput || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^(?:State|Netid)\s+/i.test(line)) continue;
    if (!/(?:^|\s)LISTEN(?:\s|$)/.test(line)) continue;
    const pidMatches = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    const nameMatches = [...line.matchAll(/\("([^"]+)",pid=\d+/g)].map((m) => m[1].toLowerCase());
    if (hasPids) {
      if (!pidMatches.some((p) => pidSet.has(p))) continue;
    } else if (!nameMatches.some((n) => n.includes('antigravity'))) {
      continue;
    }
    for (const tok of line.split(/\s+/)) {
      const parsed = parseHostPortEndpoint(tok);
      if (parsed) {
        hits.push(parsed);
        break;
      }
    }
  }
  hits.sort((a, b) => a.priority - b.priority);
  const out = [];
  const seen = new Set();
  for (const h of hits) {
    if (seen.has(h.port)) continue;
    seen.add(h.port);
    out.push(h.port);
  }
  return out;
}

function parseListeningPortsFromLsof(lsofOutput, targetPids = []) {
  const pidSet = targetPids instanceof Set ? targetPids : new Set((Array.isArray(targetPids) ? targetPids : []).map(Number));
  const hasPids = pidSet.size > 0;
  const lines = String(lsofOutput || '').split(/\r?\n/);
  const hits = [];
  const isFieldMode = lines.some((l) => /^p\d+$/.test(l.trim()));
  if (isFieldMode) {
    let curPid = 0;
    let curCmd = '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const tag = line[0];
      const val = line.slice(1);
      if (tag === 'p') {
        curPid = Number(val) || 0;
        curCmd = '';
      } else if (tag === 'c') {
        curCmd = val.toLowerCase();
      } else if (tag === 'n') {
        if (hasPids ? !pidSet.has(curPid) : !curCmd.includes('antigravity')) continue;
        const parsed = parseHostPortEndpoint(val);
        if (parsed) hits.push(parsed);
      }
    }
  } else {
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || /^COMMAND\s+PID\s+/i.test(line) || !/\(LISTEN\)\s*$/i.test(line)) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 9) continue;
      const cmd = parts[0].toLowerCase();
      const pid = Number(parts[1]);
      if (hasPids ? !pidSet.has(pid) : !cmd.includes('antigravity')) continue;
      const parsed = parseHostPortEndpoint(parts[parts.length - 2]);
      if (parsed) hits.push(parsed);
    }
  }
  hits.sort((a, b) => a.priority - b.priority);
  const out = [];
  const seen = new Set();
  for (const h of hits) {
    if (seen.has(h.port)) continue;
    seen.add(h.port);
    out.push(h.port);
  }
  return out;
}

function defaultExecFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      encoding: 'utf8',
      timeout: opts.timeout || 1800,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: opts.env || process.env
    }, (err, stdout) => {
      if (err && !stdout) {
        resolve('');
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

// ---- Target Allowlist & Probe/Inject/Dispose Builders ----

function selectHostPageTargets(targets, cdpPort, excludedPorts = []) {
  if (!Array.isArray(targets)) return [];
  const expectedPort = parseValidTcpPort(cdpPort);
  if (expectedPort === null) return [];
  const excludedSet = new Set([expectedPort]);
  if (excludedPorts instanceof Set || Array.isArray(excludedPorts)) {
    for (const p of excludedPorts) {
      const valid = parseValidTcpPort(p);
      if (valid !== null) excludedSet.add(valid);
    }
  }

  return targets.filter((t) => {
    if (!t || t.type !== 'page' || typeof t.id !== 'string' || !t.id.trim()) return false;
    let ws;
    try {
      ws = new URL(String(t.webSocketDebuggerUrl || ''));
    } catch {
      return false;
    }
    if (
      ws.protocol !== 'ws:' ||
      !isLoopbackHostname(ws.hostname) ||
      parseValidTcpPort(ws.port) !== expectedPort ||
      ws.pathname !== `/devtools/page/${t.id}` ||
      ws.username ||
      ws.password
    ) {
      return false;
    }

    let pageUrl;
    try {
      pageUrl = new URL(String(t.url || ''));
    } catch {
      return false;
    }
    const proto = pageUrl.protocol.toLowerCase();
    if (BLOCKED_TARGET_PROTOCOLS.has(proto)) return false;
    if (proto === 'http:' || proto === 'https:') {
      if (!isLoopbackHostname(pageUrl.hostname)) return false;
      const pagePort = parseValidTcpPort(pageUrl.port || (proto === 'https:' ? 443 : 80));
      if (pagePort !== null && excludedSet.has(pagePort)) return false;
      return true;
    }
    return ALLOWED_LOCAL_PROTOCOLS.has(proto);
  });
}

function buildProbeExpression() {
  return `(function () {
    try {
      if (window.top !== window) return { isHost: false, reason: 'iframe' };
      if (window.sidecar && !window.electronNative) return { isHost: false, reason: 'sidecar' };
      var isHost = Boolean(window.electronNative && typeof window.electronNative === 'object');
      var docEl = document.documentElement;
      var domMode = (docEl && ((docEl.dataset && docEl.dataset.geminiNekoHudMode) || docEl.getAttribute('data-gemini-neko-hud'))) || '';
      var hasPetDom = Boolean(document.getElementById('gemini-neko-pet-root'));
      var hasStyleDom = Boolean(document.getElementById('gemini-neko-hud-style'));
      var activeSig = typeof window.__GEMINI_NEKO_CDP_SIG__ === 'string' ? window.__GEMINI_NEKO_CDP_SIG__ : '';
      var hasDispose = typeof window.__GEMINI_NEKO_HUD_DISPOSE__ === 'function';
      var hasBody = Boolean(document.body);
      return { isHost: isHost, domMode: domMode, hasPetDom: hasPetDom, hasStyleDom: hasStyleDom, activeSig: activeSig, hasDispose: hasDispose, hasBody: hasBody };
    } catch (e) {
      return { isHost: false, error: String((e && e.message) || e) };
    }
  })()`;
}

function buildInjectionPayload({ apiBase, token, sig, hudScript }) {
  const bootJson = JSON.stringify({
    mode: 'cdp',
    apiBase: String(apiBase || ''),
    token: String(token || ''),
    sig: String(sig || '')
  });
  const sigJson = JSON.stringify(String(sig || ''));
  return `(function () {
    try {
      if (typeof window.__GEMINI_NEKO_HUD_DISPOSE__ === 'function' && window.__GEMINI_NEKO_CDP_SIG__ !== ${sigJson}) {
        try { window.__GEMINI_NEKO_HUD_DISPOSE__(); } catch (e) {}
      }
      window.__NEKO_CDP_BOOT__ = ${bootJson};
${hudScript}
    } finally {
      try { delete window.__NEKO_CDP_BOOT__; } catch (e) { window.__NEKO_CDP_BOOT__ = undefined; }
    }
    return {
      ok: true,
      leakedBoot: Boolean(window.__NEKO_CDP_BOOT__),
      domMode: (document.documentElement && ((document.documentElement.dataset && document.documentElement.dataset.geminiNekoHudMode) || document.documentElement.getAttribute('data-gemini-neko-hud'))) || ''
    };
  })()`;
}

function buildDisposeExpression() {
  return `(function () {
    try {
      if (typeof window.__GEMINI_NEKO_HUD_DISPOSE__ === 'function') {
        window.__GEMINI_NEKO_HUD_DISPOSE__();
        return { disposed: true };
      }
      return { disposed: false };
    } catch (e) {
      return { disposed: false, error: String((e && e.message) || e) };
    }
  })()`;
}

// ---- Cross-Platform Shortcut Inspection & Idempotent Patching ----

function patchLinuxDesktopEntryContent(content) {
  const text = String(content || '');
  const lines = text.split(/\r?\n/);
  let changed = false;
  let hasMatchingExec = false;
  let alreadyHasFlag = false;

  const nextLines = lines.map((line) => {
    if (!/^\s*Exec\s*=/i.test(line)) return line;
    const eqIdx = line.indexOf('=');
    const prefix = line.slice(0, eqIdx + 1);
    const val = line.slice(eqIdx + 1).trim();
    if (!/antigravity/i.test(val)) return line;
    hasMatchingExec = true;
    if (/(?:^|\s)--remote-debugging-port(?:=|\s|$)/i.test(val)) {
      alreadyHasFlag = true;
      return line;
    }
    const flags = /(?:^|\s)--remote-debugging-address(?:=|\s|$)/i.test(val)
      ? '--remote-debugging-port=0'
      : '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1';

    // Insert right after the executable token (handling optional surrounding quotes)
    let exeEnd = 0;
    if (val.startsWith('"') || val.startsWith("'")) {
      const q = val[0];
      const closeIdx = val.indexOf(q, 1);
      exeEnd = closeIdx > 0 ? closeIdx + 1 : val.length;
    } else {
      const spIdx = val.search(/\s/);
      exeEnd = spIdx >= 0 ? spIdx : val.length;
    }
    const exePart = val.slice(0, exeEnd);
    const restPart = val.slice(exeEnd).trim();
    changed = true;
    return `${prefix}${exePart} ${flags}${restPart ? ' ' + restPart : ''}`;
  });

  return {
    changed,
    hasMatchingExec,
    alreadyHasFlag: hasMatchingExec && !changed && alreadyHasFlag,
    content: nextLines.join('\n')
  };
}

function unpatchLinuxDesktopEntryContent(content) {
  const text = String(content || '');
  const lines = text.split(/\r?\n/);
  let changed = false;
  let hasMatchingExec = false;

  const nextLines = lines.map((line) => {
    if (!/^\s*Exec\s*=/i.test(line)) return line;
    const eqIdx = line.indexOf('=');
    const prefix = line.slice(0, eqIdx + 1);
    const val = line.slice(eqIdx + 1).trim();
    if (!/antigravity/i.test(val)) return line;
    hasMatchingExec = true;
    if (!/(?:^|\s)--remote-debugging-port=0(?=\s|$)/i.test(val)) {
      return line;
    }
    const cleaned = val
      .replace(/(?:^|\s)--remote-debugging-port=0(?=\s|$)/gi, ' ')
      .replace(/(?:^|\s)--remote-debugging-address=127\.0\.0\.1(?=\s|$)/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned === val) return line;
    changed = true;
    return `${prefix}${cleaned}`;
  });

  return {
    changed,
    hasMatchingExec,
    content: nextLines.join('\n')
  };
}

function collectLnkFilesInDir(dirPath, maxDepth = 1) {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.lnk')) {
        out.push(full);
      } else if (ent.isDirectory() && depth < maxDepth) {
        walk(full, depth + 1);
      }
    }
  };
  walk(dirPath, 0);
  return out;
}

const WIN_PATCH_LNK_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$rawJson = $env:NEKO_LNK_CANDIDATES
if ([string]::IsNullOrWhiteSpace($rawJson)) { Write-Output '[]'; exit 0 }
$paths = $rawJson | ConvertFrom-Json
if ($paths -is [string]) { $paths = @($paths) }
$dryRun = $env:NEKO_LNK_DRY_RUN -eq '1'
$sh = New-Object -ComObject WScript.Shell
$out = @()
foreach ($p in $paths) {
  if ([string]::IsNullOrWhiteSpace($p) -or -not (Test-Path -LiteralPath $p)) { continue }
  try {
    $lnk = $sh.CreateShortcut($p)
    $target = [string]$lnk.TargetPath
    if ($target -notmatch '(?i)(^|[\\\\/])Antigravity(\\s*-\\s*Insiders)?\\.exe$') { continue }
    $args = [string]$lnk.Arguments
    if ($args -match '(?i)(^|\\s)--remote-debugging-port(=|\\s|$)') {
      $out += [PSCustomObject]@{ path = $p; status = 'already_ok'; arguments = $args }
    } else {
      $prefix = '--remote-debugging-port=0'
      if ($args -notmatch '(?i)(^|\\s)--remote-debugging-address(=|\\s|$)') {
        $prefix += ' --remote-debugging-address=127.0.0.1'
      }
      $nextArgs = if ([string]::IsNullOrWhiteSpace($args)) { $prefix } else { "$prefix $args" }
      if (-not $dryRun) {
        $lnk.Arguments = $nextArgs
        $lnk.Save()
      }
      $out += [PSCustomObject]@{ path = $p; status = $(if ($dryRun) { 'would_patch' } else { 'patched' }); arguments = $nextArgs }
    }
  } catch {
    $out += [PSCustomObject]@{ path = $p; status = 'error'; error = $_.Exception.Message }
  }
}
ConvertTo-Json -InputObject @($out) -Compress
`.trim();

const WIN_REVERT_LNK_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$rawJson = $env:NEKO_LNK_CANDIDATES
if ([string]::IsNullOrWhiteSpace($rawJson)) { Write-Output '[]'; exit 0 }
$paths = $rawJson | ConvertFrom-Json
if ($paths -is [string]) { $paths = @($paths) }
$dryRun = $env:NEKO_LNK_DRY_RUN -eq '1'
$sh = New-Object -ComObject WScript.Shell
$out = @()
foreach ($p in $paths) {
  if ([string]::IsNullOrWhiteSpace($p) -or -not (Test-Path -LiteralPath $p)) { continue }
  try {
    $lnk = $sh.CreateShortcut($p)
    $target = [string]$lnk.TargetPath
    if ($target -notmatch '(?i)(^|[\\\\/])Antigravity(\\s*-\\s*Insiders)?\\.exe$') { continue }
    $args = [string]$lnk.Arguments
    if ($args -notmatch '(?i)(^|\\s)--remote-debugging-port=0(\\s|$)') {
      $out += [PSCustomObject]@{ path = $p; status = 'already_clean'; arguments = $args }
    } else {
      $nextArgs = $args -replace '(?i)(^|\\s)--remote-debugging-port=0(?=\\s|$)', ' '
      $nextArgs = $nextArgs -replace '(?i)(^|\\s)--remote-debugging-address=127\\.0\\.0\\.1(?=\\s|$)', ' '
      $nextArgs = ($nextArgs -replace '\\s+', ' ').Trim()
      if (-not $dryRun) {
        $lnk.Arguments = $nextArgs
        $lnk.Save()
      }
      $out += [PSCustomObject]@{ path = $p; status = $(if ($dryRun) { 'would_revert' } else { 'reverted' }); arguments = $nextArgs }
    }
  } catch {
    $out += [PSCustomObject]@{ path = $p; status = 'error'; error = $_.Exception.Message }
  }
}
ConvertTo-Json -InputObject @($out) -Compress
`.trim();

// ---- Lightweight app.asar HUD Patch Detection (slice read, zero full-file load) ----

function getDefaultAsarCandidatePaths({ platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  const candidates = [];
  if (env && env.ANTIGRAVITY_RESOURCES_DIR) {
    candidates.push(path.join(env.ANTIGRAVITY_RESOURCES_DIR, 'app.asar'));
  }
  if (platform === 'win32') {
    const localApp = (env && env.LOCALAPPDATA) || path.join(homeDir, 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'Programs', 'antigravity', 'resources', 'app.asar'),
      path.join(localApp, 'Programs', 'Antigravity', 'resources', 'app.asar')
    );
  } else if (platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents/Resources/app.asar');
  } else {
    candidates.push(
      '/opt/Antigravity/resources/app.asar',
      '/usr/share/antigravity/resources/app.asar',
      path.join(homeDir, '.local', 'share', 'antigravity', 'resources', 'app.asar')
    );
  }
  return candidates;
}

function readExactFromFd(fd, buf, offset, length, position) {
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, buf, offset + totalRead, length - totalRead, position + totalRead);
    if (n <= 0) return false;
    totalRead += n;
  }
  return true;
}

function lookupAsarHeaderEntry(header, relPath) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  let node = header;
  let unpacked = false;
  for (let i = 0; i < parts.length; i += 1) {
    if (!node || !node.files || typeof node.files !== 'object') return null;
    const entry = node.files[parts[i]];
    if (!entry || typeof entry !== 'object') return null;
    unpacked = Boolean(unpacked || entry.unpacked);
    if (i === parts.length - 1) {
      if (entry.files || entry.link !== undefined) return null;
      return { entry, unpacked };
    }
    node = entry;
  }
  return null;
}

function readAsarEntrySlice(fd, header, payloadStart, fileSize, relPath) {
  const found = lookupAsarHeaderEntry(header, relPath);
  if (!found || found.unpacked) return null;
  const { entry } = found;
  if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_ASAR_ENTRY_INSPECT_BYTES) {
    return null;
  }
  const offsetStr = String(entry.offset);
  if (!/^\d+$/.test(offsetStr)) return null;
  const offset = Number(offsetStr);
  if (!Number.isSafeInteger(offset) || payloadStart + offset + entry.size > fileSize) {
    return null;
  }
  const buf = Buffer.allocUnsafe(entry.size);
  if (entry.size === 0) return buf;
  return readExactFromFd(fd, buf, 0, entry.size, payloadStart + offset) ? buf : null;
}

function inspectAsarHudPatch(asarPath, { env = process.env, homeDir = os.homedir() } = {}) {
  if (!asarPath) return { exists: false, patched: false, reason: '' };
  let fd = null;
  try {
    fd = fs.openSync(asarPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < 16) return { exists: false, patched: false, reason: '' };

    const pre = Buffer.allocUnsafe(16);
    if (!readExactFromFd(fd, pre, 0, 16, 0)) return { exists: true, patched: false, reason: '' };
    if (pre.readUInt32LE(0) !== 4) return { exists: true, patched: false, reason: '' };

    const headerSize = pre.readUInt32LE(4);
    const jsonSize = pre.readUInt32LE(12);
    if (headerSize < 8 || jsonSize > headerSize - 8 || 8 + headerSize > st.size || jsonSize > MAX_ASAR_ENTRY_INSPECT_BYTES) {
      return { exists: true, patched: false, reason: '' };
    }

    const headerBuf = Buffer.allocUnsafe(jsonSize);
    if (!readExactFromFd(fd, headerBuf, 0, jsonSize, 16)) {
      return { exists: true, patched: false, reason: '' };
    }
    const header = JSON.parse(headerBuf.toString('utf8'));
    const payloadStart = 8 + headerSize;

    const mainBuf = readAsarEntrySlice(fd, header, payloadStart, st.size, 'dist/main.js');
    const preloadBuf = readAsarEntrySlice(fd, header, payloadStart, st.size, 'dist/preload.js');
    if (!mainBuf || !preloadBuf) return { exists: true, patched: false, reason: '' };

    const hudPatched = mainBuf.includes(ASAR_HUD_BEGIN_MARKER) && preloadBuf.includes(ASAR_HUD_BEGIN_MARKER);
    if (hudPatched) {
      return { exists: true, patched: true, reason: 'asar_hud' };
    }

    const hubPatched = mainBuf.includes(ASAR_HUB_MAIN_MARKER) && preloadBuf.includes(ASAR_HUB_PRELOAD_MARKER);
    if (hubPatched) {
      try {
        const hubHome = (env && env.AG_PLUGIN_HUB_HOME) || path.join(homeDir, '.ag-plugin-hub');
        const hubStatePath = path.join(hubHome, 'state.json');
        const hubPreloadPath = path.join(hubHome, 'plugins', 'gemini-neko-cockpit', 'hud', 'preload_hud.js');
        if (fs.existsSync(hubStatePath) && fs.existsSync(hubPreloadPath)) {
          const hubState = JSON.parse(fs.readFileSync(hubStatePath, 'utf8'));
          const status = hubState && hubState.runtimeStatuses && hubState.runtimeStatuses['gemini-neko-cockpit'];
          if (status && status.status === 'active') {
            return { exists: true, patched: true, reason: 'hub_runtime' };
          }
        }
      } catch {}
    }

    return { exists: true, patched: false, reason: '' };
  } catch {
    return { exists: false, patched: false, reason: '' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// ---- CdpHudInjector Class ----

class CdpHudInjector {
  constructor(options = {}) {
    this.pluginDir = options.pluginDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'gemini-neko-cockpit');
    this.hudBridge = options.hudBridge || null;
    this.hudScriptPath = options.hudScriptPath || '';
    this.hudScriptLoader = typeof options.hudScriptLoader === 'function' ? options.hudScriptLoader : null;
    this.getSidecarPort = typeof options.getSidecarPort === 'function' ? options.getSidecarPort : () => 0;
    this.getSidecarToken = typeof options.getSidecarToken === 'function' ? options.getSidecarToken : () => '';
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;

    this.platform = options.platform || process.platform;
    this.env = options.env || process.env;
    this.homeDir = options.homeDir || os.homedir();
    this.devToolsActivePortPaths = Array.isArray(options.devToolsActivePortPaths) ? options.devToolsActivePortPaths : null;
    this.extraUserDataDirs = Array.isArray(options.extraUserDataDirs)
      ? options.extraUserDataDirs.filter((d) => typeof d === 'string' && d.trim())
      : [];
    this.discoveredUserDataDirs = [];
    this.asarPaths = Array.isArray(options.asarPaths) ? options.asarPaths : null;
    this.detectAsarPatchFn = typeof options.detectAsarPatchFn === 'function' ? options.detectAsarPatchFn : null;
    this.shortcutDirs = Array.isArray(options.shortcutDirs) ? options.shortcutDirs : null;
    this.linuxUserApplicationsDir = options.linuxUserApplicationsDir || '';
    this.linuxSystemApplicationsDirs = Array.isArray(options.linuxSystemApplicationsDirs) ? options.linuxSystemApplicationsDirs : null;
    this.pollIntervalMs = Number(options.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS;
    this.steadyPollIntervalMs = Math.max(
      this.pollIntervalMs,
      Number(options.steadyPollIntervalMs) > 0 ? Number(options.steadyPollIntervalMs) : STEADY_POLL_INTERVAL_MS
    );
    this.currentPollIntervalMs = this.pollIntervalMs;
    this.execFileFn = typeof options.execFileFn === 'function' ? options.execFileFn : defaultExecFileAsync;
    this.processPortScanner = typeof options.processPortScanner === 'function' ? options.processPortScanner : null;
    this.cdpHttpGetJsonFn = typeof options.cdpHttpGetJsonFn === 'function' ? options.cdpHttpGetJsonFn : cdpHttpGetJson;
    this.cdpEvaluateFn = typeof options.cdpEvaluateFn === 'function' ? options.cdpEvaluateFn : cdpEvaluate;

    this.lastPortCachePath = options.lastPortCachePath || path.join(this.pluginDir, 'cdp_last_port.json');
    this.lastWorkingPort = null;
    this.lastPersistedPort = null;
    this.lastProcessScanAtMs = 0;
    this.cachedProcessScanPorts = [];
    this.lastShortcutCheckAtMs = 0;
    this.lastShortcutReport = null;
    this.cachedAsarCheck = { path: '', mtimeMs: -1, size: -1, checkedAtMs: 0, patched: false, reason: '' };

    this.cachedHudScript = { path: '', mtimeMs: -1, size: -1, content: '', hash: '' };
    this.nonHostTargets = new Map();
    this.knownHostTargets = new Map();

    this.pollTimer = null;
    this.tickInFlight = null;
    this.stopped = true;
    this.enabled = true;
    this.autoPatchShortcuts = true;

    this.status = {
      cdpEnabled: true,
      autoPatchShortcuts: true,
      state: 'injector_not_started',
      mode: 'pending',
      port: null,
      injectedTargets: 0,
      yieldedTargets: 0,
      detail: 'CDP 注入引擎待启动',
      shortcutReport: null,
      lastError: '',
      updatedAtMs: Date.now()
    };
    this._lastStatusSig = '';

    this._loadPrefsIntoFlags();
  }

  _loadPrefsIntoFlags() {
    if (this.hudBridge && typeof this.hudBridge.loadPrefs === 'function') {
      try {
        const prefs = this.hudBridge.loadPrefs();
        this.enabled = prefs.cdpInjectionEnabled !== false;
        this.autoPatchShortcuts = prefs.cdpAutoPatchShortcuts !== false;
      } catch {}
    }
  }

  _updateStatus(patch) {
    const next = {
      ...this.status,
      ...patch,
      cdpEnabled: this.enabled,
      autoPatchShortcuts: this.autoPatchShortcuts,
      shortcutReport: this.lastShortcutReport,
      updatedAtMs: Date.now()
    };
    this.status = next;
    const sig = JSON.stringify([
      next.cdpEnabled,
      next.autoPatchShortcuts,
      next.state,
      next.mode,
      next.port,
      next.injectedTargets,
      next.yieldedTargets,
      next.detail
    ]);
    if (sig !== this._lastStatusSig) {
      this._lastStatusSig = sig;
      if (this.onStateChange) {
        try { this.onStateChange(this.getPublicSummary()); } catch {}
      }
    }
  }

  getStatus() {
    return { ...this.status };
  }

  getPublicSummary() {
    const st = this.status;
    return {
      cdpEnabled: Boolean(st.cdpEnabled),
      autoPatchShortcuts: Boolean(st.autoPatchShortcuts),
      state: st.state,
      mode: st.mode,
      port: st.port ?? null,
      injectedTargets: Number(st.injectedTargets) || 0,
      yieldedTargets: Number(st.yieldedTargets) || 0,
      detail: st.detail || '',
      shortcutPatched: Boolean(st.shortcutReport && ((st.shortcutReport.patched || 0) > 0 || (st.shortcutReport.alreadyOk || 0) > 0))
    };
  }

  _readPersistedPort() {
    try {
      if (!fs.existsSync(this.lastPortCachePath)) return null;
      const raw = JSON.parse(fs.readFileSync(this.lastPortCachePath, 'utf8'));
      const port = parseValidTcpPort(raw && raw.port);
      if (port !== null) this.lastPersistedPort = port;
      return port;
    } catch {
      return null;
    }
  }

  _writePersistedPort(port) {
    const valid = parseValidTcpPort(port);
    if (valid === null) return;
    this.lastWorkingPort = valid;
    if (this.lastPersistedPort === valid && fs.existsSync(this.lastPortCachePath)) return;
    try {
      writeJsonAtomicSync(this.lastPortCachePath, { port: valid, updatedAtMs: Date.now() });
      this.lastPersistedPort = valid;
    } catch {}
  }

  _resolveHudScriptPath() {
    const candidates = [
      this.hudScriptPath,
      path.resolve(__dirname, '..', '..', 'hud', 'preload_hud.js'),
      path.join(this.pluginDir, 'hud', 'preload_hud.js')
    ].filter(Boolean);
    for (const cand of candidates) {
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
      } catch {}
    }
    return '';
  }

  loadHudScript() {
    if (this.hudScriptLoader) {
      const content = String(this.hudScriptLoader() || '');
      if (!content) return null;
      const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
      return { content, hash };
    }
    const scriptPath = this._resolveHudScriptPath();
    if (!scriptPath) return null;
    try {
      const st = fs.statSync(scriptPath);
      if (
        this.cachedHudScript.path === scriptPath &&
        this.cachedHudScript.mtimeMs === st.mtimeMs &&
        this.cachedHudScript.size === st.size &&
        this.cachedHudScript.content
      ) {
        return { content: this.cachedHudScript.content, hash: this.cachedHudScript.hash };
      }
      const content = fs.readFileSync(scriptPath, 'utf8');
      const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
      this.cachedHudScript = { path: scriptPath, mtimeMs: st.mtimeMs, size: st.size, content, hash };
      return { content, hash };
    } catch {
      return null;
    }
  }

  computeInstanceSig(sidecarPort, sidecarToken, hudScriptHash) {
    return crypto
      .createHash('sha256')
      .update(`${sidecarPort}:${sidecarToken}:${hudScriptHash}`, 'utf8')
      .digest('hex')
      .slice(0, 12);
  }

  async _scanHostProcessPorts() {
    if (this.processPortScanner) {
      const scanned = await Promise.resolve(this.processPortScanner());
      return Array.isArray(scanned) ? scanned.map(parseValidTcpPort).filter((p) => p !== null) : [];
    }

    if (this.platform === 'win32') {
      const [taskOut, netstatOut] = await Promise.all([
        this.execFileFn('tasklist', ['/FO', 'CSV', '/NH']),
        this.execFileFn('netstat', ['-ano', '-p', 'tcp'])
      ]);
      const pids = parseWindowsTasklistPids(taskOut);
      if (process.ppid && process.ppid > 0) pids.add(process.ppid);
      return parseWindowsNetstatListeningPorts(netstatOut, pids, process.ppid || 0);
    }

    if (this.platform === 'linux') {
      const psOut = await this.execFileFn('ps', ['-eo', 'pid=,args=']);
      const procs = parsePsProcessListOutput(psOut);
      procs.sort((a, b) => Number(a.isHelper) - Number(b.isHelper));
      this.discoveredUserDataDirs = [...new Set(procs.map((p) => (p.userDataDir || '').trim()).filter(Boolean))];
      const ports = [];
      const seen = new Set();
      const push = (p) => {
        const v = parseValidTcpPort(p);
        if (v !== null && !seen.has(v)) {
          seen.add(v);
          ports.push(v);
        }
      };
      const mainPids = new Set(procs.filter((p) => !p.isHelper).map((p) => p.pid));
      const targetPids = mainPids.size > 0 ? mainPids : new Set(procs.map((p) => p.pid));
      for (const p of procs) {
        if (p.debugPort) push(p.debugPort);
      }
      const ssOut = await this.execFileFn('ss', ['-lntp']);
      const ssPorts = parseListeningPortsFromSs(ssOut, targetPids);
      for (const p of ssPorts) push(p);
      if (ssPorts.length === 0) {
        const lsofOut = await this.execFileFn('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']);
        for (const p of parseListeningPortsFromLsof(lsofOut, targetPids)) push(p);
      }
      return ports;
    }

    if (this.platform === 'darwin') {
      const psOut = await this.execFileFn('ps', ['-ax', '-o', 'pid=,command=']);
      const procs = parsePsProcessListOutput(psOut);
      procs.sort((a, b) => Number(a.isHelper) - Number(b.isHelper));
      this.discoveredUserDataDirs = [...new Set(procs.map((p) => (p.userDataDir || '').trim()).filter(Boolean))];
      const ports = [];
      const seen = new Set();
      const push = (p) => {
        const v = parseValidTcpPort(p);
        if (v !== null && !seen.has(v)) {
          seen.add(v);
          ports.push(v);
        }
      };
      const mainPids = new Set(procs.filter((p) => !p.isHelper).map((p) => p.pid));
      const targetPids = mainPids.size > 0 ? mainPids : new Set(procs.map((p) => p.pid));
      for (const p of procs) {
        if (p.debugPort) push(p.debugPort);
      }
      const lsofOut = await this.execFileFn('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']);
      for (const p of parseListeningPortsFromLsof(lsofOut, targetPids)) push(p);
      return ports;
    }

    return [];
  }

  async discoverCdpPorts({ allowProcessScan = true } = {}) {
    const ordered = [];
    const seen = new Set();
    const push = (port, source) => {
      const valid = parseValidTcpPort(port);
      if (valid === null || seen.has(valid)) return;
      seen.add(valid);
      ordered.push({ port: valid, source });
    };

    // Tier 1: DevToolsActivePort files (including configured & previously discovered --user-data-dir paths)
    const mergedExtraUserDataDirs = [...new Set([...this.extraUserDataDirs, ...this.discoveredUserDataDirs])];
    const activeEntries = readDevToolsActivePortEntries({
      platform: this.platform,
      env: this.env,
      homeDir: this.homeDir,
      devToolsActivePortPaths: this.devToolsActivePortPaths,
      extraUserDataDirs: mergedExtraUserDataDirs
    });
    for (const entry of activeEntries) {
      push(entry.port, entry.source);
    }

    // Tier 2: In-memory last working port + disk cache
    if (this.lastWorkingPort !== null) {
      push(this.lastWorkingPort, 'memory_cache');
    }
    const persisted = this._readPersistedPort();
    if (persisted !== null) {
      push(persisted, 'disk_cache');
    }

    // Tier 3: Throttled OS host process loopback LISTEN port scan (max once per 15s)
    if (allowProcessScan) {
      const now = Date.now();
      const prevDirs = new Set(mergedExtraUserDataDirs);
      if (now - this.lastProcessScanAtMs >= PROCESS_SCAN_COOLDOWN_MS) {
        this.lastProcessScanAtMs = now;
        try {
          this.cachedProcessScanPorts = await this._scanHostProcessPorts();
        } catch {
          this.cachedProcessScanPorts = [];
        }
      }
      if (!this.devToolsActivePortPaths) {
        const newlyDiscoveredDirs = this.discoveredUserDataDirs.filter((d) => !prevDirs.has(d));
        if (newlyDiscoveredDirs.length > 0) {
          const extraActiveEntries = readDevToolsActivePortEntries({
            platform: this.platform,
            env: this.env,
            homeDir: this.homeDir,
            extraUserDataDirs: newlyDiscoveredDirs
          });
          for (const entry of extraActiveEntries) {
            push(entry.port, entry.source);
          }
        }
      }
      for (const p of this.cachedProcessScanPorts) {
        push(p, 'process_scan');
      }
    }

    return ordered;
  }

  _detectNativeAsarPatch() {
    if (this.detectAsarPatchFn) {
      try {
        const res = this.detectAsarPatchFn();
        return {
          patched: Boolean(res && res.patched),
          reason: String((res && res.reason) || '')
        };
      } catch {
        return { patched: false, reason: '' };
      }
    }

    const candidates = this.asarPaths !== null
      ? this.asarPaths
      : getDefaultAsarCandidatePaths({
          platform: this.platform,
          env: this.env,
          homeDir: this.homeDir
        });

    const cached = this.cachedAsarCheck;
    if (cached.path) {
      try {
        const st = fs.statSync(cached.path);
        if (st.isFile() && st.mtimeMs === cached.mtimeMs && st.size === cached.size) {
          return { patched: cached.patched, reason: cached.reason };
        }
      } catch {
        // Cached path disappeared; rescan candidates below
      }
    } else if (cached.checkedAtMs > 0 && Date.now() - cached.checkedAtMs < ASAR_MISS_COOLDOWN_MS) {
      return { patched: false, reason: '' };
    }

    for (const asarPath of candidates) {
      if (!asarPath) continue;
      let st = null;
      try {
        st = fs.statSync(asarPath);
        if (!st.isFile()) continue;
      } catch {
        continue;
      }
      const res = inspectAsarHudPatch(asarPath, { env: this.env, homeDir: this.homeDir });
      this.cachedAsarCheck = {
        path: asarPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        checkedAtMs: Date.now(),
        patched: Boolean(res && res.patched),
        reason: String((res && res.reason) || '')
      };
      return { patched: this.cachedAsarCheck.patched, reason: this.cachedAsarCheck.reason };
    }

    this.cachedAsarCheck = {
      path: '',
      mtimeMs: -1,
      size: -1,
      checkedAtMs: Date.now(),
      patched: false,
      reason: ''
    };
    return { patched: false, reason: '' };
  }

  async _probeCandidateEndpoint(cand, excludedSet, excludedPorts) {
    if (!cand || excludedSet.has(cand.port)) return null;
    try {
      const list = await this.cdpHttpGetJsonFn({
        host: '127.0.0.1',
        port: cand.port,
        path: '/json/list',
        timeoutMs: 1200
      });
      if (!Array.isArray(list)) return null;
      const pageTargets = selectHostPageTargets(list, cand.port, excludedPorts);
      return { port: cand.port, source: cand.source, targets: pageTargets, allTargetsCount: list.length };
    } catch {
      if (cand.port === this.lastWorkingPort) {
        this.lastWorkingPort = null;
      }
      return null;
    }
  }

  async _inspectEndpointTargets(endpoint, { sidecarPort, sidecarToken, instanceSig, hudScriptContent }) {
    const now = Date.now();
    for (const [k, ts] of this.nonHostTargets.entries()) {
      if (now - ts > NON_HOST_CACHE_TTL_MS) this.nonHostTargets.delete(k);
    }

    const probeExpr = buildProbeExpression();
    let injectedCount = 0;
    let yieldedCount = 0;
    let hostWindowCount = 0;
    let lastError = '';

    for (const target of endpoint.targets) {
      if (!this.enabled) break;
      const cacheKey = `${target.id}@${target.url}`;
      const cachedNonHostTs = this.nonHostTargets.get(cacheKey);
      if (cachedNonHostTs && now - cachedNonHostTs < NON_HOST_CACHE_TTL_MS) {
        continue;
      }

      let probe = null;
      try {
        probe = await this.cdpEvaluateFn(target.webSocketDebuggerUrl, probeExpr, 2500);
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
        continue;
      }

      if (!probe || !probe.isHost) {
        this.nonHostTargets.set(cacheKey, Date.now());
        continue;
      }

      hostWindowCount += 1;
      this.knownHostTargets.set(target.id, {
        id: target.id,
        port: endpoint.port,
        wsUrl: target.webSocketDebuggerUrl,
        url: target.url,
        lastSeenAt: Date.now()
      });

      if (!probe.hasBody) {
        continue;
      }

      if (probe.domMode === 'asar' || (!probe.domMode && probe.hasPetDom)) {
        yieldedCount += 1;
        continue;
      }

      const isHealthyMounted =
        probe.domMode === 'cdp' &&
        (probe.hasPetDom || probe.hasStyleDom) &&
        probe.activeSig === instanceSig;

      if (isHealthyMounted) {
        injectedCount += 1;
        continue;
      }

      if (!this.enabled) break;

      const injectExpr = buildInjectionPayload({
        apiBase: `http://127.0.0.1:${sidecarPort}`,
        token: sidecarToken,
        sig: instanceSig,
        hudScript: hudScriptContent
      });

      try {
        await this.cdpEvaluateFn(target.webSocketDebuggerUrl, injectExpr, 5000);
        injectedCount += 1;
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
      }
    }

    return { injectedCount, yieldedCount, hostWindowCount, lastError };
  }

  async _findActiveCdpEndpoint() {
    const excludedPorts = [parseValidTcpPort(this.getSidecarPort())].filter((p) => p !== null);
    const excludedSet = new Set(excludedPorts);
    const probedPorts = new Set(excludedPorts);
    let firstResponded = null;

    const tryCandidates = async (candidates) => {
      for (const cand of candidates) {
        if (probedPorts.has(cand.port)) continue;
        probedPorts.add(cand.port);
        const ep = await this._probeCandidateEndpoint(cand, excludedSet, excludedPorts);
        if (!ep) continue;
        if (ep.targets.length > 0) return ep;
        if (!firstResponded) firstResponded = ep;
      }
      return null;
    };

    const tier12 = await this.discoverCdpPorts({ allowProcessScan: false });
    const hit12 = await tryCandidates(tier12);
    if (hit12) return hit12;

    const allWithTier3 = await this.discoverCdpPorts({ allowProcessScan: true });
    const seen12 = new Set(tier12.map((c) => c.port));
    const tier3Only = allWithTier3.filter((c) => !seen12.has(c.port));
    if (tier3Only.length > 0) {
      const hit3 = await tryCandidates(tier3Only);
      if (hit3) return hit3;
    }

    return firstResponded;
  }

  async tickOnce() {
    if (this.tickInFlight) return this.tickInFlight;
    this.tickInFlight = this._runTickInternal().finally(() => {
      this.tickInFlight = null;
    });
    return this.tickInFlight;
  }

  async _runTickInternal() {
    if (!this.enabled) {
      this._updateStatus({
        state: 'disabled',
        mode: 'asar_only',
        port: null,
        injectedTargets: 0,
        yieldedTargets: 0,
        detail: 'CDP 动态注入已关闭',
        lastError: ''
      });
      return this.getStatus();
    }

    const sidecarPort = parseValidTcpPort(this.getSidecarPort());
    if (sidecarPort === null) {
      this._updateStatus({
        state: 'waiting_for_sidecar',
        mode: 'pending',
        detail: '等待 Sidecar 端口就绪'
      });
      return this.getStatus();
    }

    const hudScriptObj = this.loadHudScript();
    if (!hudScriptObj || !hudScriptObj.content) {
      this._updateStatus({
        state: 'error',
        mode: 'pending',
        detail: '未找到 hud/preload_hud.js 注入脚本',
        lastError: 'preload_hud.js not found'
      });
      return this.getStatus();
    }

    const sidecarToken = String(this.getSidecarToken() || '');
    const instanceSig = this.computeInstanceSig(sidecarPort, sidecarToken, hudScriptObj.hash);
    const excludedPorts = [sidecarPort];
    const excludedSet = new Set(excludedPorts);
    const probedPorts = new Set(excludedPorts);

    let fallbackError = null;
    let fallbackTrustedEmpty = null;

    const evaluateCandidates = async (candidates) => {
      for (const cand of candidates) {
        if (!this.enabled) return null;
        if (probedPorts.has(cand.port)) continue;
        probedPorts.add(cand.port);

        const ep = await this._probeCandidateEndpoint(cand, excludedSet, excludedPorts);
        if (!ep) continue;

        const res = await this._inspectEndpointTargets(ep, {
          sidecarPort,
          sidecarToken,
          instanceSig,
          hudScriptContent: hudScriptObj.content
        });
        if (!this.enabled) return null;

        if (res.hostWindowCount > 0) {
          return { endpoint: ep, ...res };
        }

        if (ep.port === this.lastWorkingPort) {
          this.lastWorkingPort = null;
        }
        if (res.lastError && !fallbackError) {
          fallbackError = { endpoint: ep, ...res };
        }
        if (
          ep.source !== 'memory_cache' &&
          ep.source !== 'disk_cache' &&
          ep.targets.length === 0 &&
          !fallbackTrustedEmpty
        ) {
          fallbackTrustedEmpty = { endpoint: ep, ...res };
        }
      }
      return null;
    };

    const tier12 = await this.discoverCdpPorts({ allowProcessScan: false });
    let hit = await evaluateCandidates(tier12);
    if (!this.enabled) return this.getStatus();

    if (!hit) {
      const allWithTier3 = await this.discoverCdpPorts({ allowProcessScan: true });
      const tier3Only = allWithTier3.filter((c) => !probedPorts.has(c.port));
      if (tier3Only.length > 0) {
        hit = await evaluateCandidates(tier3Only);
      }
    }

    if (!this.enabled) return this.getStatus();

    if (hit && hit.hostWindowCount > 0) {
      this._writePersistedPort(hit.endpoint.port);
      if (hit.injectedCount > 0) {
        this._updateStatus({
          state: 'active',
          mode: 'cdp',
          port: hit.endpoint.port,
          injectedTargets: hit.injectedCount,
          yieldedTargets: hit.yieldedCount,
          detail: `已通过 CDP 动态注入 ${hit.injectedCount} 个主窗口`,
          lastError: hit.lastError
        });
      } else if (hit.yieldedCount > 0) {
        this._updateStatus({
          state: 'yielded_to_asar',
          mode: 'asar',
          port: hit.endpoint.port,
          injectedTargets: 0,
          yieldedTargets: hit.yieldedCount,
          detail: '检测到 app.asar 原生补丁生效中，CDP 已自动静默避让',
          lastError: hit.lastError
        });
      } else if (hit.lastError) {
        this._updateStatus({
          state: 'error',
          mode: 'pending',
          port: hit.endpoint.port,
          injectedTargets: 0,
          yieldedTargets: 0,
          detail: `CDP 注入异常：${hit.lastError}`,
          lastError: hit.lastError
        });
      } else {
        this._updateStatus({
          state: 'waiting_for_window',
          mode: 'pending',
          port: hit.endpoint.port,
          injectedTargets: 0,
          yieldedTargets: 0,
          detail: '已连接 CDP 端口，等待主窗口就绪',
          lastError: ''
        });
      }
      return this.getStatus();
    }

    if (fallbackError) {
      this._updateStatus({
        state: 'error',
        mode: 'pending',
        port: fallbackError.endpoint.port,
        injectedTargets: 0,
        yieldedTargets: 0,
        detail: `CDP 注入异常：${fallbackError.lastError}`,
        lastError: fallbackError.lastError
      });
      return this.getStatus();
    }

    if (fallbackTrustedEmpty) {
      this._updateStatus({
        state: 'waiting_for_window',
        mode: 'pending',
        port: fallbackTrustedEmpty.endpoint.port,
        injectedTargets: 0,
        yieldedTargets: 0,
        detail: '已连接 CDP 端口，等待主窗口就绪',
        lastError: ''
      });
      return this.getStatus();
    }

    const asarPatch = this._detectNativeAsarPatch();
    if (asarPatch.patched) {
      this._updateStatus({
        state: 'yielded_to_asar',
        mode: 'asar',
        port: null,
        injectedTargets: 0,
        yieldedTargets: 0,
        detail: '检测到 app.asar 原生补丁生效中，CDP 已自动静默避让',
        lastError: ''
      });
      return this.getStatus();
    }

    if (this.autoPatchShortcuts) {
      void this.ensureCdpLaunchShortcuts({ force: false }).catch(() => {});
    }
    const shortcutReady = Boolean(
      this.lastShortcutReport &&
      ((this.lastShortcutReport.patched || 0) > 0 || (this.lastShortcutReport.alreadyOk || 0) > 0)
    );
    this._updateStatus({
      state: 'port_missing_need_relaunch',
      mode: 'pending',
      port: null,
      injectedTargets: 0,
      yieldedTargets: 0,
      detail: shortcutReady
        ? '已自动就绪快捷方式调试参数，从桌面/开始菜单重开一次客户端即可激活猫娘挂件'
        : '未检测到客户端 CDP 调试端口，重开客户端后即可自动注入',
      lastError: ''
    });
    return this.getStatus();
  }

  async disposeAllInjectedTargets() {
    const wsUrls = new Set();
    try {
      const excludedPorts = [parseValidTcpPort(this.getSidecarPort())].filter((p) => p !== null);
      const excludedSet = new Set(excludedPorts);
      const candidates = await this.discoverCdpPorts({ allowProcessScan: true });
      const probed = new Set(excludedPorts);
      for (const cand of candidates) {
        if (probed.has(cand.port)) continue;
        probed.add(cand.port);
        const ep = await this._probeCandidateEndpoint(cand, excludedSet, excludedPorts);
        if (ep && Array.isArray(ep.targets)) {
          for (const t of ep.targets) {
            if (t && t.webSocketDebuggerUrl) wsUrls.add(t.webSocketDebuggerUrl);
          }
        }
      }
    } catch {}
    for (const entry of this.knownHostTargets.values()) {
      if (entry && entry.wsUrl) wsUrls.add(entry.wsUrl);
    }

    const expr = buildDisposeExpression();
    let disposedCount = 0;
    await Promise.all(
      [...wsUrls].map(async (wsUrl) => {
        try {
          const res = await this.cdpEvaluateFn(wsUrl, expr, 2000);
          if (res && res.disposed) disposedCount += 1;
        } catch {}
      })
    );
    this.knownHostTargets.clear();
    return { disposedCount };
  }

  _getNextPollDelayMs() {
    const isSteady =
      (this.status.state === 'active' && (this.status.injectedTargets || 0) > 0) ||
      this.status.state === 'yielded_to_asar';
    return isSteady ? this.steadyPollIntervalMs : this.pollIntervalMs;
  }

  _clearPollTimer() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _scheduleNextPoll() {
    if (this.stopped || !this.enabled) {
      this._clearPollTimer();
      return;
    }
    this._clearPollTimer();
    const delay = this._getNextPollDelayMs();
    this.currentPollIntervalMs = delay;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.stopped || !this.enabled) return;
      void this.tickOnce().catch(() => {}).finally(() => {
        if (!this.stopped && this.enabled) {
          this._scheduleNextPoll();
        }
      });
    }, delay);
    this.pollTimer.unref?.();
  }

  start() {
    this._loadPrefsIntoFlags();
    this.stopped = false;
    if (!this.enabled) {
      this._clearPollTimer();
      this._updateStatus({
        state: 'disabled',
        mode: 'asar_only',
        port: null,
        injectedTargets: 0,
        yieldedTargets: 0,
        detail: 'CDP 动态注入已关闭',
        lastError: ''
      });
      return;
    }

    if (this.autoPatchShortcuts) {
      void this.ensureCdpLaunchShortcuts({ force: false }).catch(() => {});
    }

    this._clearPollTimer();
    void this.tickOnce().catch(() => {}).finally(() => {
      if (!this.stopped && this.enabled) {
        this._scheduleNextPoll();
      }
    });
  }

  async stop({ unload = false } = {}) {
    this.stopped = true;
    this._clearPollTimer();
    if (this.tickInFlight) {
      try { await this.tickInFlight; } catch {}
    }
    if (unload) {
      await this.disposeAllInjectedTargets();
    }
  }

  async syncWithPrefs(nextPrefs = {}) {
    const prevEnabled = this.enabled;
    this.enabled = nextPrefs.cdpInjectionEnabled !== false;
    this.autoPatchShortcuts = nextPrefs.cdpAutoPatchShortcuts !== false;

    if (!this.enabled) {
      this._clearPollTimer();
      if (this.tickInFlight) {
        try { await this.tickInFlight; } catch {}
      }
      await this.disposeAllInjectedTargets();
      this._updateStatus({
        state: 'disabled',
        mode: 'asar_only',
        port: null,
        injectedTargets: 0,
        yieldedTargets: 0,
        detail: 'CDP 动态注入已关闭',
        lastError: ''
      });
      return this.getStatus();
    }

    if (!this.stopped) {
      this._clearPollTimer();
      if (!prevEnabled && this.autoPatchShortcuts) {
        void this.ensureCdpLaunchShortcuts({ force: false }).catch(() => {});
      } else if (this.autoPatchShortcuts) {
        void this.ensureCdpLaunchShortcuts({ force: false }).catch(() => {});
      }
      await this.tickOnce();
      if (!this.stopped && this.enabled) {
        this._scheduleNextPoll();
      }
    } else {
      this._updateStatus({
        state: 'injector_not_started',
        mode: 'pending',
        detail: 'CDP 注入引擎待启动'
      });
    }
    return this.getStatus();
  }

  async ensureCdpLaunchShortcuts({ force = false, dryRun = false } = {}) {
    const now = Date.now();
    if (!force && !dryRun && this.lastShortcutCheckAtMs > 0 && now - this.lastShortcutCheckAtMs < SHORTCUT_AUTO_CHECK_COOLDOWN_MS && this.lastShortcutReport) {
      return this.lastShortcutReport;
    }
    if (!dryRun) {
      this.lastShortcutCheckAtMs = now;
    }

    let report;
    if (this.platform === 'win32') {
      report = await this._ensureWindowsShortcuts({ dryRun });
    } else if (this.platform === 'linux') {
      report = await this._ensureLinuxShortcuts({ dryRun });
    } else if (this.platform === 'darwin') {
      report = {
        platform: 'darwin',
        supported: false,
        checked: 0,
        patched: 0,
        alreadyOk: 0,
        items: [],
        guidance: 'macOS 受应用签名保护不修改 .app 包体，请通过 open -a "Antigravity" --args --remote-debugging-port=0 启动或配置快捷启动别名'
      };
    } else {
      report = {
        platform: this.platform,
        supported: false,
        checked: 0,
        patched: 0,
        alreadyOk: 0,
        items: [],
        guidance: `当前平台 (${this.platform}) 暂不支持自动修改快捷方式`
      };
    }

    if (!dryRun) {
      this.lastShortcutReport = report;
    }
    return report;
  }

  async _ensureWindowsShortcuts({ dryRun = false } = {}) {
    const dirs = this.shortcutDirs
      ? this.shortcutDirs.map((d) => ({ dir: d, maxDepth: 2 }))
      : [
          this.env.APPDATA ? { dir: path.join(this.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), maxDepth: 2 } : null,
          this.env.USERPROFILE ? { dir: path.join(this.env.USERPROFILE, 'Desktop'), maxDepth: 0 } : null,
          this.env.APPDATA ? { dir: path.join(this.env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'), maxDepth: 0 } : null
        ].filter(Boolean);

    const lnkFiles = [];
    const seen = new Set();
    for (const entry of dirs) {
      for (const f of collectLnkFilesInDir(entry.dir, entry.maxDepth)) {
        const key = f.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        lnkFiles.push(f);
      }
    }

    if (lnkFiles.length === 0) {
      return { platform: 'win32', supported: true, checked: 0, patched: 0, alreadyOk: 0, items: [] };
    }

    const encoded = Buffer.from(WIN_PATCH_LNK_PS_SCRIPT, 'utf16le').toString('base64');
    const stdout = await this.execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        timeout: 8000,
        env: {
          ...this.env,
          NEKO_LNK_CANDIDATES: JSON.stringify(lnkFiles),
          NEKO_LNK_DRY_RUN: dryRun ? '1' : '0'
        }
      }
    );

    let items = [];
    try {
      const trimmed = String(stdout || '').trim();
      const parsed = trimmed ? JSON.parse(trimmed) : [];
      items = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
    } catch {
      items = [];
    }

    let patched = 0;
    let alreadyOk = 0;
    let wouldPatch = 0;
    for (const item of items) {
      if (!item) continue;
      if (item.status === 'patched') patched += 1;
      else if (item.status === 'already_ok') alreadyOk += 1;
      else if (item.status === 'would_patch') wouldPatch += 1;
    }

    return {
      platform: 'win32',
      supported: true,
      checked: items.length,
      patched,
      alreadyOk,
      ...(dryRun ? { wouldPatch } : {}),
      items
    };
  }

  async _ensureLinuxShortcuts({ dryRun = false } = {}) {
    const userDir = this.linuxUserApplicationsDir || path.join(this.homeDir, '.local', 'share', 'applications');
    const sysDirs = this.linuxSystemApplicationsDirs || [
      '/usr/share/applications',
      '/usr/local/share/applications',
      '/var/lib/snapd/desktop/applications'
    ];

    const items = [];
    let patched = 0;
    let alreadyOk = 0;
    let wouldPatch = 0;
    const handledBasenames = new Set();

    const scanDesktopFiles = (dir) => {
      try {
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir)
          .filter((n) => n.toLowerCase().endsWith('.desktop') && /antigravity/i.test(n))
          .map((n) => path.join(dir, n));
      } catch {
        return [];
      }
    };

    // 1. Check user-level .desktop files first
    for (const filePath of scanDesktopFiles(userDir)) {
      const base = path.basename(filePath);
      handledBasenames.add(base);
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const res = patchLinuxDesktopEntryContent(raw);
        if (!res.hasMatchingExec) continue;
        if (res.alreadyHasFlag) {
          alreadyOk += 1;
          items.push({ path: filePath, status: 'already_ok' });
        } else if (res.changed) {
          if (dryRun) {
            wouldPatch += 1;
            items.push({ path: filePath, status: 'would_patch' });
          } else {
            fs.writeFileSync(filePath, res.content, 'utf8');
            patched += 1;
            items.push({ path: filePath, status: 'patched' });
          }
        }
      } catch (err) {
        items.push({ path: filePath, status: 'error', error: err.message });
      }
    }

    // 2. If no user-level override exists for a system .desktop file, derive a user-level copy (zero root)
    for (const sDir of sysDirs) {
      for (const sysPath of scanDesktopFiles(sDir)) {
        const base = path.basename(sysPath);
        if (handledBasenames.has(base)) continue;
        handledBasenames.add(base);
        try {
          const raw = fs.readFileSync(sysPath, 'utf8');
          const res = patchLinuxDesktopEntryContent(raw);
          if (!res.hasMatchingExec) continue;
          if (res.alreadyHasFlag) {
            alreadyOk += 1;
            items.push({ path: sysPath, status: 'already_ok' });
          } else if (res.changed) {
            const destPath = path.join(userDir, base);
            if (dryRun) {
              wouldPatch += 1;
              items.push({ path: destPath, source: sysPath, status: 'would_patch' });
            } else {
              fs.mkdirSync(userDir, { recursive: true });
              fs.writeFileSync(destPath, res.content, 'utf8');
              patched += 1;
              items.push({ path: destPath, source: sysPath, status: 'patched' });
            }
          }
        } catch (err) {
          items.push({ path: sysPath, status: 'error', error: err.message });
        }
      }
    }

    return {
      platform: 'linux',
      supported: true,
      checked: items.length,
      patched,
      alreadyOk,
      ...(dryRun ? { wouldPatch } : {}),
      items
    };
  }

  async revertCdpLaunchShortcuts({ dryRun = false } = {}) {
    if (this.platform === 'win32') {
      return this._revertWindowsShortcuts({ dryRun });
    }
    if (this.platform === 'linux') {
      return this._revertLinuxShortcuts({ dryRun });
    }
    return {
      platform: this.platform,
      supported: false,
      checked: 0,
      reverted: 0,
      alreadyClean: 0,
      items: []
    };
  }

  async _revertWindowsShortcuts({ dryRun = false } = {}) {
    const dirs = this.shortcutDirs
      ? this.shortcutDirs.map((d) => ({ dir: d, maxDepth: 2 }))
      : [
          this.env.APPDATA ? { dir: path.join(this.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), maxDepth: 2 } : null,
          this.env.USERPROFILE ? { dir: path.join(this.env.USERPROFILE, 'Desktop'), maxDepth: 0 } : null,
          this.env.APPDATA ? { dir: path.join(this.env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'), maxDepth: 0 } : null
        ].filter(Boolean);

    const lnkFiles = [];
    const seen = new Set();
    for (const entry of dirs) {
      for (const f of collectLnkFilesInDir(entry.dir, entry.maxDepth)) {
        const key = f.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        lnkFiles.push(f);
      }
    }

    if (lnkFiles.length === 0) {
      return { platform: 'win32', supported: true, checked: 0, reverted: 0, alreadyClean: 0, items: [] };
    }

    const encoded = Buffer.from(WIN_REVERT_LNK_PS_SCRIPT, 'utf16le').toString('base64');
    const stdout = await this.execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        timeout: 8000,
        env: {
          ...this.env,
          NEKO_LNK_CANDIDATES: JSON.stringify(lnkFiles),
          NEKO_LNK_DRY_RUN: dryRun ? '1' : '0'
        }
      }
    );

    let items = [];
    try {
      const trimmed = String(stdout || '').trim();
      const parsed = trimmed ? JSON.parse(trimmed) : [];
      items = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
    } catch {
      items = [];
    }

    let reverted = 0;
    let alreadyClean = 0;
    let wouldRevert = 0;
    for (const item of items) {
      if (!item) continue;
      if (item.status === 'reverted') reverted += 1;
      else if (item.status === 'already_clean') alreadyClean += 1;
      else if (item.status === 'would_revert') wouldRevert += 1;
    }

    return {
      platform: 'win32',
      supported: true,
      checked: items.length,
      reverted,
      alreadyClean,
      ...(dryRun ? { wouldRevert } : {}),
      items
    };
  }

  async _revertLinuxShortcuts({ dryRun = false } = {}) {
    const userDir = this.linuxUserApplicationsDir || path.join(this.homeDir, '.local', 'share', 'applications');
    const items = [];
    let reverted = 0;
    let alreadyClean = 0;
    let wouldRevert = 0;

    let desktopFiles = [];
    try {
      if (fs.existsSync(userDir)) {
        desktopFiles = fs.readdirSync(userDir)
          .filter((n) => n.toLowerCase().endsWith('.desktop') && /antigravity/i.test(n))
          .map((n) => path.join(userDir, n));
      }
    } catch {}

    for (const filePath of desktopFiles) {
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const res = unpatchLinuxDesktopEntryContent(raw);
        if (!res.hasMatchingExec) continue;
        if (!res.changed) {
          alreadyClean += 1;
          items.push({ path: filePath, status: 'already_clean' });
        } else if (dryRun) {
          wouldRevert += 1;
          items.push({ path: filePath, status: 'would_revert' });
        } else {
          fs.writeFileSync(filePath, res.content, 'utf8');
          reverted += 1;
          items.push({ path: filePath, status: 'reverted' });
        }
      } catch (err) {
        items.push({ path: filePath, status: 'error', error: err.message });
      }
    }

    return {
      platform: 'linux',
      supported: true,
      checked: items.length,
      reverted,
      alreadyClean,
      ...(dryRun ? { wouldRevert } : {}),
      items
    };
  }
}

module.exports = {
  CdpHudInjector,
  cdpEvaluate,
  cdpHttpGetJson,
  encodeWsClientFrame,
  parseLoopbackWsUrl,
  parseValidTcpPort,
  selectHostPageTargets,
  buildProbeExpression,
  buildInjectionPayload,
  buildDisposeExpression,
  getDevToolsActivePortCandidates,
  readDevToolsActivePortEntries,
  getDefaultAsarCandidatePaths,
  inspectAsarHudPatch,
  parseWindowsTasklistPids,
  parseWindowsNetstatListeningPorts,
  parsePsProcessListOutput,
  parseListeningPortsFromSs,
  parseListeningPortsFromLsof,
  patchLinuxDesktopEntryContent,
  unpatchLinuxDesktopEntryContent
};
