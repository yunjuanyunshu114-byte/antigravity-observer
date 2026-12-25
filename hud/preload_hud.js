// ===== GEMINI_NEKO_HUD_BEGIN =====
(function () {
  try {
    const rawCdpBoot =
      (typeof window === 'object' && window && window.__NEKO_CDP_BOOT__ && typeof window.__NEKO_CDP_BOOT__ === 'object')
        ? { ...window.__NEKO_CDP_BOOT__ }
        : null;
    if (typeof window === 'object' && window && Object.prototype.hasOwnProperty.call(window, '__NEKO_CDP_BOOT__')) {
      try {
        delete window.__NEKO_CDP_BOOT__;
      } catch {
        window.__NEKO_CDP_BOOT__ = undefined;
      }
    }

    if (typeof window !== 'object' || !window || window.top !== window) return;

    const RUNTIME_MODE = (rawCdpBoot && rawCdpBoot.mode === 'cdp') ? 'cdp' : 'asar';
    const CDP_API_BASE = RUNTIME_MODE === 'cdp' ? String(rawCdpBoot.apiBase || '').replace(/\/+$/, '') : '';
    const CDP_AUTH_TOKEN = RUNTIME_MODE === 'cdp' ? String(rawCdpBoot.token || '') : '';
    const CDP_INSTANCE_SIG = RUNTIME_MODE === 'cdp' ? String(rawCdpBoot.sig || '') : '';

    const getDocHudMode = () => {
      const docEl = typeof document !== 'undefined' && document && document.documentElement;
      if (!docEl) return '';
      return (docEl.dataset && docEl.dataset.geminiNekoHudMode) || docEl.getAttribute('data-gemini-neko-hud') || '';
    };
    const setDocHudMode = (mode) => {
      const docEl = typeof document !== 'undefined' && document && document.documentElement;
      if (!docEl) return;
      if (mode) {
        if (docEl.dataset) docEl.dataset.geminiNekoHudMode = mode;
        docEl.setAttribute('data-gemini-neko-hud', mode);
      } else {
        if (docEl.dataset) delete docEl.dataset.geminiNekoHudMode;
        docEl.removeAttribute('data-gemini-neko-hud');
      }
    };

    if (RUNTIME_MODE === 'asar') {
      if (globalThis.__GEMINI_NEKO_PRELOAD_HUD__) return;
      if (getDocHudMode() === 'cdp') {
        try {
          document.dispatchEvent(new CustomEvent('gemini-neko-hud-dispose-cdp'));
        } catch {}
      }
      globalThis.__GEMINI_NEKO_PRELOAD_HUD__ = true;
      setDocHudMode('asar');
    } else {
      if (!CDP_API_BASE) return;
      const existingMode = getDocHudMode();
      if (existingMode === 'asar' || (!existingMode && document.getElementById('gemini-neko-pet-root'))) {
        return;
      }
      if (typeof window.__GEMINI_NEKO_HUD_DISPOSE__ === 'function') {
        if (
          CDP_INSTANCE_SIG &&
          window.__GEMINI_NEKO_CDP_SIG__ === CDP_INSTANCE_SIG &&
          (document.getElementById('gemini-neko-pet-root') || document.getElementById('gemini-neko-hud-style'))
        ) {
          return;
        }
        try {
          window.__GEMINI_NEKO_HUD_DISPOSE__();
        } catch {}
      }
      window.__GEMINI_NEKO_CDP_SIG__ = CDP_INSTANCE_SIG;
      setDocHudMode('cdp');
    }

    const ipcRenderer = RUNTIME_MODE === 'asar'
      ? (typeof require === 'function' ? (require('electron') || {}).ipcRenderer : null)
      : null;
    if (RUNTIME_MODE === 'asar' && !ipcRenderer) return;

    let hudDisposed = false;
    const hudAbort = new AbortController();
    let domMutationObs = null;
    let domObsThrottleTimer = null;
    let domObsRafId = 0;
    let domObsLastRunAt = 0;
    let domObsRafScheduled = false;
    let windowResizeTimer = null;
    const navSyncTimers = new Set();

    const HUD_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    async function cdpFetchJson(reqPath, options = {}) {
      const headers = { Accept: 'application/json' };
      if (CDP_AUTH_TOKEN) headers['X-Sidecar-Token'] = CDP_AUTH_TOKEN;
      const fetchOpts = { method: options.method || 'GET', headers };
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        fetchOpts.body = JSON.stringify(options.body);
      }
      const res = await fetch(`${CDP_API_BASE}${reqPath}`, fetchOpts);
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const err = new Error((data && data.error) || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return data;
    }

    function readFileAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取文件失败'));
        reader.readAsDataURL(file);
      });
    }

    function pickFileAndUpload({ accept, maxBytes, tooLargeError, endpoint, buildBody }) {
      if (hudDisposed || !document.body) {
        return Promise.resolve({ ok: false, canceled: true });
      }
      return new Promise((resolve) => {
        let settled = false;
        let focusTimer = null;
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.setAttribute('data-gn-file-picker', '1');
        input.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';

        const cleanup = () => {
          if (focusTimer) {
            clearTimeout(focusTimer);
            focusTimer = null;
          }
          try { window.removeEventListener('focus', onWindowFocus, true); } catch {}
          try { hudAbort.signal.removeEventListener('abort', onAbort); } catch {}
          try { input.remove(); } catch {}
        };

        const finish = (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        };

        const onAbort = () => finish({ ok: false, canceled: true });
        const onWindowFocus = () => {
          if (settled || focusTimer) return;
          focusTimer = setTimeout(() => {
            focusTimer = null;
            if (!settled && (!input.files || input.files.length === 0)) {
              finish({ ok: false, canceled: true });
            }
          }, 350);
        };

        input.addEventListener('cancel', () => finish({ ok: false, canceled: true }), { once: true });
        input.addEventListener('change', async () => {
          const file = input.files && input.files[0];
          if (!file) {
            finish({ ok: false, canceled: true });
            return;
          }
          if (typeof file.size === 'number' && (file.size <= 0 || file.size > maxBytes)) {
            finish({ ok: false, error: tooLargeError });
            return;
          }
          try {
            const dataUrl = await readFileAsDataUrl(file);
            if (hudDisposed) {
              finish({ ok: false, canceled: true });
              return;
            }
            const res = await cdpFetchJson(endpoint, {
              method: 'POST',
              body: buildBody(file, dataUrl)
            });
            finish(res || { ok: false, error: '上传失败' });
          } catch (err) {
            finish({ ok: false, error: (err && err.message) || '上传失败' });
          }
        }, { once: true });

        window.addEventListener('focus', onWindowFocus, true);
        hudAbort.signal.addEventListener('abort', onAbort, { once: true });
        document.body.appendChild(input);
        try {
          input.click();
        } catch (err) {
          finish({ ok: false, error: (err && err.message) || '打开文件选择器失败' });
        }
      });
    }

    function makeEmptyBreakdown(id, conv) {
      return {
        id: id || '',
        currentTokens: conv ? (conv.contextTokens || 0) : 0,
        observedCeiling: conv ? (conv.contextMaxTokens || 0) : 0,
        contextSource: conv ? (conv.contextSource || 'server') : 'none',
        compactCount: conv ? (conv.compactions || 0) : 0,
        rounds: conv ? (conv.rounds || 0) : 0,
        steps: conv ? (conv.steps || 0) : 0,
        tokPerSec: conv ? (conv.tokPerSec || 0) : 0,
        ttftMs: conv ? (conv.ttftMs || 0) : 0,
        cacheHitPct: conv ? (conv.cacheHitPct ?? null) : null,
        totalInputTokens: conv ? (conv.inputTokens || 0) : 0,
        totalCacheReadTokens: conv ? (conv.cacheReadTokens || 0) : 0,
        totalOutputTokens: conv ? (conv.outputTokens || 0) : 0,
        totalTokens: conv ? (conv.totalTokens || 0) : 0,
        serverTokenBreakdown: conv ? (conv.tokenBreakdown || null) : null,
        categories: [],
        activeSkills: [],
        heaviestSteps: [],
        topFiles: []
      };
    }

    async function invokeHud(channel, ...args) {
      if (RUNTIME_MODE === 'asar') {
        return ipcRenderer.invoke(channel, ...args);
      }

      switch (channel) {
        case 'neko-hud:get-boot':
          return cdpFetchJson('/api/hud/boot');
        case 'neko-hud:save-prefs': {
          const patch = (args[0] && typeof args[0] === 'object') ? args[0] : {};
          const saved = await cdpFetchJson('/api/hud/prefs', { method: 'POST', body: patch });
          if (patch.cdpInjectionEnabled === false && saved && saved.cdpInjectionEnabled === false) {
            setTimeout(() => {
              disposeHud();
            }, 120);
          }
          return saved;
        }
        case 'neko-hud:record-turn-quota':
          return cdpFetchJson('/api/hud/record-turn-quota', {
            method: 'POST',
            body: (args[0] && typeof args[0] === 'object') ? args[0] : {}
          });
        case 'neko-hud:get-side-pane-bounds':
          return { active: false, left: 0, rightInset: 0, top: 0, bottom: 0, rects: [] };
        case 'neko-hud:set-overlay-active': {
          const next = Boolean(args[0]);
          try {
            const setPortal =
              window.electronNative &&
              window.electronNative.wcvBrowser &&
              window.electronNative.wcvBrowser.setPortalOverlayOpen;
            if (typeof setPortal === 'function') {
              await Promise.resolve(setPortal(next));
              return { ok: true, changed: true, active: next };
            }
          } catch {}
          return { ok: false, changed: false, active: next };
        }
        case 'neko-hud:pick-frame':
          return pickFileAndUpload({
            accept: '.png,.webp,.jpg,.jpeg,.gif,image/png,image/webp,image/jpeg,image/gif',
            maxBytes: 6 * 1024 * 1024,
            tooLargeError: '图片为空或超过 6MB 限制',
            endpoint: '/api/hud/upload-frame',
            buildBody: (file, dataUrl) => ({
              frameKey: args[0] || 'idle',
              fileName: file.name || 'custom.png',
              dataUrl
            })
          });
        case 'neko-hud:reset-frames':
          return cdpFetchJson('/api/hud/reset-frames', {
            method: 'POST',
            body: { frameKey: typeof args[0] === 'string' ? args[0] : '' }
          });
        case 'neko-hud:pick-audio':
          return pickFileAndUpload({
            accept: '.wav,.mp3,.ogg,.m4a,.aac,.flac,.webm,audio/*',
            maxBytes: 8 * 1024 * 1024,
            tooLargeError: '音频文件为空或超过 8MB 限制',
            endpoint: '/api/hud/upload-audio',
            buildBody: (file, dataUrl) => ({
              slot: args[0] || 'release',
              fileName: file.name || 'custom.wav',
              dataUrl
            })
          });
        case 'neko-hud:reset-audio':
          return cdpFetchJson('/api/hud/reset-audio', {
            method: 'POST',
            body: { slot: typeof args[0] === 'string' ? args[0] : '' }
          });
        case 'neko-hud:get-state': {
          const convId = typeof args[0] === 'string' ? args[0].trim().toLowerCase() : '';
          const forceArg = args[1];
          const qs = new URLSearchParams();
          qs.set('convId', convId);
          qs.set('strict', '1');
          if (forceArg === 'turn-end') {
            qs.set('force', 'turn-end');
          } else if (forceArg === 'busy') {
            qs.set('mode', 'busy');
          } else if (forceArg) {
            qs.set('force', '1');
            qs.set('refresh', '1');
          }
          return cdpFetchJson(`/api/hud/state?${qs.toString()}`);
        }
        case 'neko-hud:forget-account':
          return cdpFetchJson('/api/account-quotas/forget', {
            method: 'POST',
            body: { email: String(args[0] || '').trim().toLowerCase() }
          });
        case 'neko-hud:get-breakdown': {
          const cleanId = typeof args[0] === 'string' ? args[0].trim().toLowerCase() : '';
          if (!HUD_UUID_RE.test(cleanId)) {
            return makeEmptyBreakdown('', null);
          }
          try {
            const res = await cdpFetchJson(`/api/context-breakdown?id=${encodeURIComponent(cleanId)}`);
            if (res && !res.error) return res;
          } catch {}
          const stateConv = (hud && hud.state && hud.state.conv && String(hud.state.conv.id || '').toLowerCase() === cleanId)
            ? hud.state.conv
            : null;
          return makeEmptyBreakdown(cleanId, stateConv);
        }
        case 'neko-hud:list-conversations':
          return cdpFetchJson('/api/hud/conversations').catch(() => []);
        case 'neko-hud:get-daily-tokens': {
          const nDays = Math.max(1, Math.min(366, parseInt(String(args[0] || '14'), 10) || 14));
          const qs = new URLSearchParams({ days: String(nDays) });
          if (args[1]) qs.set('refresh', '1');
          return cdpFetchJson(`/api/daily-tokens?${qs.toString()}`);
        }
        default:
          return null;
      }
    }

    const IDS = {
      style: 'gemini-neko-hud-style',
      stats: 'gemini-neko-stats-bar',
      petRoot: 'gemini-neko-pet-root',
      modal: 'gemini-neko-observer-modal',
      dailyModal: 'gemini-neko-daily-modal'
    };

    const PAT_CURSOR_SVG = encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 28 28"><path d="M12.5 4.2c-.9 0-1.6.7-1.6 1.6v6.7l-.9-.9c-.7-.7-1.8-.7-2.4 0-.7.7-.6 1.8.1 2.4l4.1 4.2c1.1 1.1 2.5 1.8 4.1 1.8h2.6c2.7 0 4.9-2.2 4.9-4.9V9.8c0-.8-.7-1.5-1.5-1.5s-1.5.7-1.5 1.5v1.6h-.5V7.1c0-.8-.7-1.5-1.5-1.5s-1.5.7-1.5 1.5v3.6h-.5V5.8c0-.9-.7-1.6-1.6-1.6s-1.6.7-1.6 1.6v4.9h-.5V5.8c0-.9-.7-1.6-1.6-1.6z" fill="#fff" stroke="#3b2d5e" stroke-width="1.5" stroke-linejoin="round"/></svg>`
    );

    const BUILTIN_DIALOGUES = [
      '好猫猫... ♥',
      '好模型... ↓',
      'token 自由喵～',
      '今天也要一起写厉害的代码喵！',
      'Gemini 5h 还有 {quota_5h}% 呢，放心使唤本喵～',
      '上下文才占 {ctx_pct}%，本喵还很有精神喵！',
      '本对话已用 {tokens} token 啦，真能聊喵～',
      '吃饱大米就继续干活喵！',
      '不知道用户有什么用…反正本喵很可爱喵！',
      '别戳太用力啦……会变笨的喵 ><'
    ];

    const mkIco = (inner, size = 13) =>
      `<svg class="gn-ui-ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
    const ICONS = {
      sparkle: mkIco('<path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2L12 3z"/>', 13),
      layers: mkIco('<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>', 13),
      activity: mkIco('<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>', 13),
      zap: mkIco('<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>', 13),
      search: mkIco('<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>', 13),
      refresh: mkIco('<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>', 12),
      settings: mkIco('<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="11" cy="18" r="2"/>', 13),
      calendar: mkIco('<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>', 13),
      type: mkIco('<polyline points="4 7 4 4 20 4 20 7"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/>', 13),
      wrench: mkIco('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>', 12.5),
      book: mkIco('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>', 12.5),
      flame: mkIco('<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>', 12.5),
      file: mkIco('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>', 12.5),
      users: mkIco('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>', 12),
      close: mkIco('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>', 13)
    };

    const CSS = `
/* Antigravity Observer In-Window HUD + Gemini Catgirl Corner Widget */
#${IDS.stats} {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: nowrap;
  gap: 6px 9px;
  width: fit-content;
  max-width: calc(100% - 12px);
  height: auto;
  min-height: calc(var(--gn-stats-fs, 10.5px) + 5px);
  margin: 1px auto -3px;
  padding: 1px 8px;
  font-size: var(--gn-stats-fs, 10.5px);
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  color: var(--muted-foreground, #8e929b);
  user-select: none;
  cursor: pointer;
  border-radius: 999px;
  transition: background 0.16s ease, color 0.16s ease;
  -webkit-app-region: no-drag;
}
#${IDS.stats}:hover {
  color: var(--foreground, #e5e7eb);
  background: color-mix(in srgb, var(--foreground, #888) 7%, transparent);
}
#${IDS.stats} .gn-seg {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
  flex-shrink: 0;
}
#${IDS.stats} .gn-ico {
  width: calc(var(--gn-stats-fs, 10.5px) + 0.5px);
  height: calc(var(--gn-stats-fs, 10.5px) + 0.5px);
  opacity: 0.78;
  flex-shrink: 0;
}
#${IDS.stats} .gn-dot-sep {
  opacity: 0.45;
  margin: 0 1px;
}
#${IDS.stats} .gn-compact-pill {
  font-size: max(9px, calc(var(--gn-stats-fs, 10.5px) - 1px));
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.16);
  color: #f59e0b;
  font-weight: 600;
}

.gn-ui-ico {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
  opacity: 0.72;
  display: inline-block;
  vertical-align: -2px;
}
.gn-ico-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.gn-bar-row {
  margin-bottom: 7px;
}
.gn-bar-meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  margin-bottom: 4px;
}
.gn-bar-track {
  height: 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--foreground, #fff) 9%, transparent);
  overflow: hidden;
}
.gn-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.25s ease, background 0.25s ease;
}
.gn-kv-k {
  font-size: 11px;
  font-weight: 400;
  color: var(--muted-foreground, #8e8e93);
}
.gn-kv-v {
  font-size: 13.5px;
  font-weight: 600;
  margin-top: 3px;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
}
.gn-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
  background: color-mix(in srgb, var(--foreground, #fff) 3%, transparent);
  color: inherit;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.gn-chip:hover {
  border-color: color-mix(in srgb, var(--foreground, #fff) 22%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 8%, transparent);
}
.gn-chip.is-active {
  background: var(--foreground, #ededed);
  color: var(--background, #111113);
  border-color: transparent;
  font-weight: 600;
}
.gn-icon-btn {
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted-foreground, #8e8e93);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.14s ease, color 0.14s ease;
}
.gn-icon-btn:hover {
  background: color-mix(in srgb, var(--foreground, #fff) 8%, transparent);
  color: var(--foreground, #ededed);
}
.gn-select {
  height: 28px;
  max-width: 340px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
  background: color-mix(in srgb, var(--foreground, #fff) 4%, transparent);
  color: inherit;
  font-size: 12px;
  outline: none;
  cursor: pointer;
  transition: border-color 0.14s ease, background 0.14s ease;
}
.gn-select:hover,
.gn-select:focus {
  border-color: color-mix(in srgb, var(--foreground, #fff) 26%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 7%, transparent);
}

/* ---- Bottom-Right Gemini Catgirl Corner Widget ---- */
#${IDS.petRoot} {
  position: fixed;
  z-index: 2147482800;
  user-select: none;
  -webkit-user-select: none;
  -webkit-user-drag: none;
  -webkit-app-region: no-drag;
  pointer-events: none;
  transition: left 0.22s cubic-bezier(0.22, 1, 0.36, 1), top 0.22s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
#${IDS.petRoot}.is-dragging,
#${IDS.petRoot}.is-resizing {
  transition: none !important;
}
#${IDS.petRoot} * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}
#${IDS.petRoot},
#${IDS.petRoot}:focus,
#${IDS.petRoot}:focus-visible,
#${IDS.petRoot}:focus-within,
#${IDS.petRoot} *,
#${IDS.petRoot} *:focus,
#${IDS.petRoot} *:focus-visible,
#${IDS.petRoot} *:focus-within {
  outline: none !important;
  outline-width: 0 !important;
  outline-style: none !important;
  outline-color: transparent !important;
  -webkit-focus-ring-color: transparent !important;
  -webkit-tap-highlight-color: transparent !important;
}
#${IDS.petRoot} .gn-stage,
#${IDS.petRoot} .gn-avatar-btn,
#${IDS.petRoot} .gn-avatar-btn:focus,
#${IDS.petRoot} .gn-avatar-btn:focus-visible,
#${IDS.petRoot} .gn-frame {
  border: 0 !important;
  box-shadow: none !important;
}
#${IDS.petRoot} .gn-stage {
  position: relative;
  pointer-events: auto;
  width: var(--gn-size, 112px);
  height: var(--gn-size, 112px);
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
}
#${IDS.petRoot}.is-left .gn-stage {
  justify-content: flex-start;
}
#${IDS.petRoot}.is-top .gn-stage {
  align-items: flex-start;
}

/* Avatar Q-Elastic Wrapper & Frames */
#${IDS.petRoot} .gn-avatar-btn {
  position: relative;
  width: 100%;
  height: 100%;
  padding: 0;
  margin: 0;
  border: 0;
  background: transparent;
  outline: none;
  cursor: url("data:image/svg+xml,${PAT_CURSOR_SVG}") 13 9, pointer;
  touch-action: none;
  transform-origin: 50% 100%;
  transition: transform 0.24s cubic-bezier(0.34, 1.56, 0.64, 1), filter 0.2s ease;
  filter: drop-shadow(0 4px 12px rgba(15, 13, 38, 0.28));
}
#${IDS.petRoot}.is-top .gn-avatar-btn {
  transform-origin: 50% 0%;
}
#${IDS.petRoot} .gn-avatar-btn:hover {
  filter: drop-shadow(0 6px 16px rgba(109, 40, 217, 0.34));
}
#${IDS.petRoot}.is-dragging .gn-avatar-btn {
  cursor: grabbing;
  transform: scale(1.04) rotate(-2deg);
}
#${IDS.petRoot} .gn-avatar-flip {
  width: 100%;
  height: 100%;
  position: relative;
  transform-origin: 50% 100%;
  transition: transform 0.24s cubic-bezier(0.34, 1.56, 0.64, 1);
  pointer-events: none;
}
#${IDS.petRoot}.is-top .gn-avatar-flip {
  transform-origin: 50% 0%;
}
#${IDS.petRoot}.is-left .gn-avatar-flip {
  transform: scaleX(-1);
}
#${IDS.petRoot} .gn-avatar-btn.is-pressed .gn-avatar-flip {
  transform: scaleX(1.06) scaleY(0.87) !important;
  transition: transform 0.07s ease-out !important;
}
#${IDS.petRoot}.is-left .gn-avatar-btn.is-pressed .gn-avatar-flip {
  transform: scaleX(-1.06) scaleY(0.87) !important;
}
#${IDS.petRoot} .gn-avatar-anim {
  width: 100%;
  height: 100%;
  position: relative;
  pointer-events: none;
  animation: gnNekoFloat 4.4s ease-in-out infinite;
}
#${IDS.petRoot}[data-pose="eat"] .gn-avatar-anim {
  animation: gnNekoEat 0.68s ease-in-out infinite;
}
#${IDS.petRoot}[data-pose="xd"] .gn-avatar-anim {
  animation: gnNekoPoke 0.38s ease-out;
}
#${IDS.petRoot}[data-pose="grin"] .gn-avatar-anim {
  animation: gnNekoGrin 0.55s ease-in-out infinite;
}
#${IDS.petRoot}[data-pose="wait"] .gn-avatar-anim {
  animation: gnNekoWait 0.9s ease-in-out infinite;
}
@keyframes gnNekoFloat {
  0%, 100% { transform: translateY(0px); }
  50% { transform: translateY(-2.5px); }
}
@keyframes gnNekoEat {
  0%, 100% { transform: translateY(0px) scale(1, 1); }
  35% { transform: translateY(1px) scale(1.02, 0.98); }
  70% { transform: translateY(-2px) scale(0.99, 1.02); }
}
@keyframes gnNekoPoke {
  0% { transform: scale(1.04, 0.94) rotate(-2deg); }
  45% { transform: scale(0.97, 1.04) rotate(2deg); }
  100% { transform: scale(1, 1) rotate(0deg); }
}
@keyframes gnNekoGrin {
  0%, 100% { transform: translateY(0px) rotate(-1deg); }
  50% { transform: translateY(-3px) rotate(1.5deg); }
}
@keyframes gnNekoWait {
  0%, 100% { transform: translateY(0px) rotate(0deg); }
  25% { transform: translateY(-3.5px) rotate(-1.6deg); }
  50% { transform: translateY(0px) rotate(0deg); }
  75% { transform: translateY(-2.5px) rotate(1.6deg); }
}

#${IDS.petRoot} .gn-frame {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  object-position: bottom right;
  opacity: 0;
  pointer-events: none;
  -webkit-user-drag: none;
  user-select: none;
}
#${IDS.petRoot} .gn-frame.is-active {
  opacity: 1;
}

/* ---- SVG Oval Thought Bubble (Left-Click 3-Step Flow) ---- */
#${IDS.petRoot} .gn-thought-wrap {
  position: absolute;
  bottom: calc(100% - 4px);
  right: 12px;
  width: min(calc(222px * var(--gn-bubble-scale, 1)), calc(100vw - 24px));
  height: calc(152px * var(--gn-bubble-scale, 1));
  pointer-events: none;
  opacity: 0;
  transform: translateY(8px) scale(0.92);
  transform-origin: 76% 96%;
  transition: opacity 0.2s ease, transform 0.22s cubic-bezier(0.34, 1.4, 0.64, 1), width 0.16s ease, height 0.16s ease;
  z-index: 9;
}
#${IDS.petRoot}.is-left .gn-thought-wrap {
  right: auto;
  left: 12px;
  transform-origin: 24% 96%;
}
#${IDS.petRoot}.is-top .gn-thought-wrap {
  bottom: auto;
  top: calc(100% - 4px);
  transform: translateY(-8px) scale(0.92);
  transform-origin: 76% 4%;
}
#${IDS.petRoot}.is-top.is-left .gn-thought-wrap {
  transform-origin: 24% 4%;
}
#${IDS.petRoot}.is-bubble-open .gn-thought-wrap {
  opacity: 1;
  pointer-events: none;
  transform: translateY(0) scale(1);
}
#${IDS.petRoot}.is-panel-open .gn-thought-wrap,
#${IDS.petRoot}.is-panel-open .gn-thought-hit {
  opacity: 0 !important;
  pointer-events: none !important;
}
#${IDS.petRoot}.is-bubble-passthrough .gn-thought-wrap,
#${IDS.petRoot}.is-bubble-passthrough .gn-thought-wrap *,
#${IDS.petRoot}.is-bubble-passthrough .gn-thought-hit {
  pointer-events: none !important;
  cursor: default !important;
}
#${IDS.petRoot} .gn-thought-svg {
  width: 100%;
  height: 100%;
  display: block;
  overflow: visible;
  pointer-events: none;
  filter: drop-shadow(0 10px 22px rgba(24, 34, 78, 0.24)) drop-shadow(0 2px 6px rgba(99, 102, 241, 0.14));
  transition: transform 0.25s ease;
}
#${IDS.petRoot}.is-left .gn-thought-svg {
  transform: scaleX(-1);
}
#${IDS.petRoot}.is-top .gn-thought-svg {
  transform: scaleY(-1);
}
#${IDS.petRoot}.is-top.is-left .gn-thought-svg {
  transform: scale(-1, -1);
}
#${IDS.petRoot} .gn-thought-hit {
  position: absolute;
  left: 8%;
  top: 4.8%;
  width: 84%;
  height: 65.6%;
  border-radius: 999px;
  pointer-events: none;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: calc(7px * var(--gn-bubble-scale, 1)) calc(14px * var(--gn-bubble-scale, 1));
  overflow: hidden;
  transition: opacity 0.12s ease;
}
#${IDS.petRoot}.is-bubble-open .gn-thought-hit {
  pointer-events: auto;
}
#${IDS.petRoot}.is-top .gn-thought-hit {
  top: 29.6%;
}
#${IDS.petRoot} .gn-thought-hit.is-fading {
  opacity: 0;
}
.gn-th-label {
  font-size: calc(11px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 700;
  color: #3b4b8c;
  line-height: 1.2;
}
.gn-th-hero {
  font-size: calc(21px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 900;
  line-height: 1.1;
  margin: 1px 0 2px;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}
.gn-th-sub {
  font-size: calc(10px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 600;
  color: #5b6b88;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
}
.gn-th-line {
  font-size: calc(13px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 800;
  color: #33418c;
  line-height: 1.35;
  word-break: break-word;
  max-width: 100%;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.gn-th-quota-card {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: calc(3.5px * var(--gn-bubble-scale, 1));
}
.gn-th-q-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: calc(3px * var(--gn-bubble-scale, 1));
  font-size: calc(10px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 700;
  color: #526096;
  letter-spacing: 0.04em;
  line-height: 1.1;
}
.gn-th-q-star {
  color: #7c3aed;
  font-size: calc(9.5px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  line-height: 1;
}
.gn-th-q-hero {
  display: inline-flex;
  align-items: baseline;
  justify-content: center;
  gap: calc(2px * var(--gn-bubble-scale, 1));
  line-height: 1;
  margin: calc(0.5px * var(--gn-bubble-scale, 1)) 0;
}
.gn-th-q-prefix {
  font-size: calc(13px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 800;
  opacity: 0.85;
  letter-spacing: 0.02em;
}
.gn-th-q-num {
  font-size: calc(27px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 900;
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
  background-image: var(--gn-hero-grad);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  filter: drop-shadow(0 2px 6px var(--gn-hero-glow));
}
.gn-th-q-unit {
  font-size: calc(14px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 800;
  opacity: 0.9;
}
.gn-th-q-bar {
  width: 58%;
  height: calc(3.5px * var(--gn-bubble-scale, 1));
  border-radius: 999px;
  background: rgba(99, 102, 241, 0.12);
  overflow: hidden;
  margin: calc(1px * var(--gn-bubble-scale, 1)) 0 calc(2px * var(--gn-bubble-scale, 1));
}
.gn-th-q-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.3s cubic-bezier(0.22, 1, 0.36, 1);
}
.gn-th-q-week {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: calc(4.5px * var(--gn-bubble-scale, 1));
  padding: calc(2.5px * var(--gn-bubble-scale, 1)) calc(9px * var(--gn-bubble-scale, 1));
  border-radius: 999px;
  background: linear-gradient(135deg, rgba(99, 102, 241, 0.08), rgba(168, 85, 247, 0.06));
  border: 1px solid rgba(99, 102, 241, 0.16);
  font-size: calc(10.5px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 700;
  color: #475569;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.gn-th-q-dot {
  width: calc(5.5px * var(--gn-bubble-scale, 1));
  height: calc(5.5px * var(--gn-bubble-scale, 1));
  border-radius: 50%;
  flex-shrink: 0;
}
.gn-th-q-week-val {
  font-weight: 900;
  color: #1e293b;
}
#${IDS.petRoot}.is-review-alert .gn-thought-svg .gn-th-outline {
  stroke: #d97706 !important;
}
#${IDS.petRoot}.is-review-alert .gn-thought-svg .gn-th-sparkle {
  fill: #f59e0b;
  opacity: 0.55;
}
.gn-th-proj {
  font-size: calc(14px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 900;
  color: #b45309;
  line-height: 1.25;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gn-th-hint {
  margin-top: 3px;
  font-size: calc(9px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  color: #94a3b8;
  font-weight: 600;
}
.gn-th-bars {
  width: 84%;
  display: flex;
  flex-direction: column;
  gap: calc(3.5px * var(--gn-bubble-scale, 1));
}
.gn-th-bar-row {
  display: flex;
  flex-direction: column;
  gap: calc(1.5px * var(--gn-bubble-scale, 1));
}
.gn-th-bar-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(4px * var(--gn-bubble-scale, 1));
  white-space: nowrap;
  font-size: calc(10px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));
  font-weight: 800;
  color: #000000;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
}
.gn-th-bar-track {
  width: 100%;
  height: calc(6px * var(--gn-bubble-scale, 1));
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.25);
  overflow: hidden;
}
.gn-th-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.25s ease;
}

/* ---- Right-Click Card (Image 4) & Standalone Settings Popover ---- */
#${IDS.petRoot} .gn-panel {
  position: absolute;
  bottom: calc(100% + 6px);
  right: 8px;
  width: 312px;
  max-width: calc(100vw - 20px);
  max-height: min(76vh, 540px);
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--foreground, #fff) 16%, transparent) transparent;
  padding: 12px 13px;
  border-radius: 12px;
  background: var(--popover, var(--card, #161618));
  color: var(--popover-foreground, var(--foreground, #ededed));
  border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.44), 0 0 0 1px color-mix(in srgb, var(--foreground, #fff) 4%, transparent);
  backdrop-filter: blur(18px);
  -webkit-font-smoothing: antialiased;
  z-index: 12;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(8px) scale(0.97);
  transition: opacity 0.18s ease, transform 0.18s ease, visibility 0.18s ease;
}
#${IDS.petRoot} .gn-panel::-webkit-scrollbar,
.gn-modal-body::-webkit-scrollbar,
.gn-dialogue-list::-webkit-scrollbar {
  width: 5px;
  height: 5px;
}
#${IDS.petRoot} .gn-panel::-webkit-scrollbar-track,
.gn-modal-body::-webkit-scrollbar-track,
.gn-dialogue-list::-webkit-scrollbar-track {
  background: transparent;
}
#${IDS.petRoot} .gn-panel::-webkit-scrollbar-thumb,
.gn-modal-body::-webkit-scrollbar-thumb,
.gn-dialogue-list::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--foreground, #fff) 16%, transparent);
  border-radius: 999px;
}
#${IDS.petRoot} .gn-panel::-webkit-scrollbar-thumb:hover,
.gn-modal-body::-webkit-scrollbar-thumb:hover,
.gn-dialogue-list::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--foreground, #fff) 28%, transparent);
}
#${IDS.petRoot}.is-left .gn-panel {
  right: auto;
  left: 8px;
}
#${IDS.petRoot}.is-top .gn-panel {
  bottom: auto;
  top: calc(100% + 6px);
  transform: translateY(-8px) scale(0.97);
}
#${IDS.petRoot}.is-panel-open .gn-panel {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transform: translateY(0) scale(1);
}

.gn-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 9px;
  border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.08));
}
.gn-card-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  min-width: 0;
}
.gn-state-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--foreground, #fff) 6%, transparent);
  color: var(--muted-foreground, #a1a1aa);
  border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
  white-space: nowrap;
}
.gn-state-tag::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: #71717a;
  flex-shrink: 0;
}
.gn-state-tag.is-eat {
  background: rgba(245, 158, 11, 0.12);
  color: color-mix(in srgb, #f59e0b 75%, var(--foreground, #fef3c7));
  border-color: rgba(245, 158, 11, 0.3);
}
.gn-state-tag.is-eat::before { background: #f59e0b; }
.gn-state-tag.is-xd {
  background: rgba(236, 72, 153, 0.12);
  color: color-mix(in srgb, #ec4899 72%, var(--foreground, #fce7f3));
  border-color: rgba(236, 72, 153, 0.3);
}
.gn-state-tag.is-xd::before { background: #ec4899; }
.gn-state-tag.is-grin {
  background: rgba(16, 185, 129, 0.12);
  color: color-mix(in srgb, #10b981 75%, var(--foreground, #d1fae5));
  border-color: rgba(16, 185, 129, 0.3);
}
.gn-state-tag.is-grin::before { background: #10b981; }
.gn-state-tag.is-wait {
  background: rgba(245, 158, 11, 0.16);
  color: color-mix(in srgb, #f59e0b 82%, var(--foreground, #fef3c7));
  border-color: rgba(217, 119, 6, 0.4);
}
.gn-state-tag.is-wait::before { background: #f59e0b; }
.gn-card-sec {
  margin-top: 11px;
}
.gn-card-sec-title {
  font-size: 11px;
  font-weight: 500;
  color: var(--muted-foreground, #8e8e93);
  margin-bottom: 6px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}
.gn-kv-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
.gn-kv {
  padding: 7px 9px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--foreground, #fff) 3%, transparent);
  border: 1px solid var(--border, rgba(255, 255, 255, 0.08));
}
.gn-sub-breakdown {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  margin-top: 5px;
  font-size: 10px;
  color: var(--muted-foreground, #8e8e93);
}
.gn-card-actions {
  display: flex;
  gap: 6px;
  margin-top: 12px;
  flex-wrap: wrap;
}
.gn-btn {
  flex: 1 1 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
  background: color-mix(in srgb, var(--foreground, #fff) 4%, transparent);
  color: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: center;
  white-space: nowrap;
  transition: border-color 0.14s ease, background 0.14s ease, opacity 0.14s ease;
}
.gn-btn:hover {
  border-color: color-mix(in srgb, var(--foreground, #fff) 20%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 9%, transparent);
}
.gn-btn-primary {
  background: var(--primary, var(--foreground, #ededed));
  color: var(--primary-foreground, var(--background, #111113));
  border-color: transparent;
  font-weight: 600;
}
.gn-btn-primary:hover {
  background: var(--primary, var(--foreground, #ededed));
  border-color: transparent;
  opacity: 0.9;
}
.gn-btn-primary .gn-ui-ico {
  opacity: 0.92;
}
.gn-gh-wrap {
  margin-top: 9px;
  padding: 8px 6px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--foreground, #fff) 4%, transparent);
  border: 1px solid color-mix(in srgb, var(--border, rgba(255,255,255,0.1)) 85%, transparent);
}
.gn-gh-grid-row {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  gap: 4px;
}
.gn-gh-cal-col {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.gn-gh-months {
  position: relative;
  height: 13px;
  font-size: 9.5px;
  color: var(--muted-foreground, #94a3b8);
  line-height: 13px;
  margin-bottom: 3px;
}
.gn-gh-month {
  position: absolute;
  top: 0;
  white-space: nowrap;
}
.gn-gh-weekdays {
  display: grid;
  grid-template-rows: repeat(7, 11px);
  gap: 2px;
  width: 14px;
  flex-shrink: 0;
  font-size: 9px;
  line-height: 11px;
  color: var(--muted-foreground, #94a3b8);
  text-align: right;
  padding-right: 1px;
  padding-top: 16px;
}
.gn-gh-weeks {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
}
.gn-gh-col {
  display: grid;
  grid-template-rows: repeat(7, 11px);
  gap: 2px;
}
.gn-gh-cell {
  width: 11px;
  height: 11px;
  border-radius: 2.5px;
  cursor: pointer;
  border: 1px solid color-mix(in srgb, var(--foreground, #888) 8%, transparent);
  transition: transform 0.1s ease, box-shadow 0.1s ease, border-color 0.1s ease;
}
.gn-gh-cell.is-future {
  visibility: hidden;
  pointer-events: none;
}
#${IDS.petRoot} .gn-gh-cell:hover,
#${IDS.petRoot} .gn-gh-cell.is-selected {
  border-color: #8b5cf6 !important;
  box-shadow: 0 0 0 1.5px rgba(139, 92, 246, 0.85) !important;
  transform: scale(1.08);
  position: relative;
  z-index: 2;
}
.gn-gh-legend {
  margin-top: 7px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 9.5px;
  color: var(--muted-foreground, #94a3b8);
}
.gn-gh-legend-swatches {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.gn-gh-swatch {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  display: inline-block;
  border: 1px solid color-mix(in srgb, var(--foreground, #888) 8%, transparent);
}
.gn-gh-detail {
  margin-top: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  border: 1px solid color-mix(in srgb, var(--border, rgba(255,255,255,0.1)) 85%, transparent);
  font-size: 10.5px;
  line-height: 1.45;
}
.gn-set-row {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--border, rgba(255,255,255,0.08)) 85%, transparent);
}
.gn-set-label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11.5px;
  font-weight: 600;
  margin-bottom: 5px;
}
.gn-mode-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  font-weight: 600;
  padding: 1.5px 7px;
  border-radius: 999px;
  white-space: nowrap;
  border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
  background: color-mix(in srgb, var(--foreground, #fff) 6%, transparent);
  color: var(--muted-foreground, #a1a1aa);
}
.gn-mode-badge::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}
.gn-mode-badge.is-cdp {
  background: rgba(16, 185, 129, 0.14);
  color: color-mix(in srgb, #10b981 78%, var(--foreground, #d1fae5));
  border-color: rgba(16, 185, 129, 0.34);
}
.gn-mode-badge.is-asar {
  background: rgba(139, 92, 246, 0.14);
  color: color-mix(in srgb, #8b5cf6 78%, var(--foreground, #ede9fe));
  border-color: rgba(139, 92, 246, 0.34);
}
.gn-mode-note {
  margin-top: 6px;
  padding: 5px 7px;
  border-radius: 6px;
  font-size: 10px;
  line-height: 1.42;
  background: color-mix(in srgb, var(--foreground, #fff) 4%, transparent);
  border: 1px solid color-mix(in srgb, var(--border, rgba(255, 255, 255, 0.1)) 85%, transparent);
  color: var(--muted-foreground, #a1a1aa);
}
.gn-mode-note.is-warn {
  background: rgba(245, 158, 11, 0.11);
  border-color: rgba(245, 158, 11, 0.32);
  color: color-mix(in srgb, #f59e0b 82%, var(--foreground, #fef3c7));
}
.gn-range {
  width: 100%;
  accent-color: var(--foreground, #e4e4e7);
  cursor: pointer;
}
.gn-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.gn-input-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.gn-text-input {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--border, rgba(255,255,255,0.22)) 90%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  color: inherit;
  font-size: 11px;
  outline: none;
}
.gn-text-input:focus {
  border-color: color-mix(in srgb, var(--foreground, #fff) 32%, transparent);
}
.gn-dialogue-list {
  margin-top: 6px;
  max-height: 92px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.gn-dialogue-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 3px 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  font-size: 10.5px;
}
.gn-dialogue-item span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gn-del-btn {
  border: 0;
  background: transparent;
  color: var(--muted-foreground, #94a3b8);
  cursor: pointer;
  font-size: 12px;
  padding: 0 3px;
  line-height: 1;
}
.gn-del-btn:hover {
  color: #ef4444;
}
.gn-sound-list {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.gn-sound-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  font-size: 10.5px;
}
.gn-sound-meta {
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
}
.gn-sound-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.72;
  font-size: 10px;
}
.gn-sound-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}
.gn-other-accounts {
  margin-top: 7px;
  padding-top: 6px;
  border-top: 1px dashed color-mix(in srgb, var(--foreground, #fff) 14%, transparent);
}
.gn-other-accounts-title {
  font-size: 10px;
  font-weight: 700;
  opacity: 0.78;
  margin-bottom: 4px;
}
.gn-other-acc-card {
  padding: 5px 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  margin-bottom: 4px;
  font-size: 10px;
}
.gn-other-acc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 2px;
}
.gn-other-acc-email {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.gn-other-acc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  line-height: 1.4;
}
.gn-reset-expired {
  color: #10b981;
  font-weight: 700;
}

/* Floating Heart / Sparkle Particles */
.gn-particle {
  position: fixed;
  z-index: 2147482950;
  pointer-events: none;
  font-size: 14px;
  font-weight: 700;
  animation: gnParticleRise 0.92s cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
@keyframes gnParticleRise {
  0% { opacity: 0; transform: translate(-50%, 0) scale(0.6); }
  20% { opacity: 1; transform: translate(-50%, -10px) scale(1.12); }
  100% { opacity: 0; transform: translate(-50%, -48px) scale(0.88); }
}

@media (prefers-reduced-motion: reduce) {
  #${IDS.petRoot} .gn-avatar-anim {
    animation: none !important;
  }
}

/* Full Context Observation Modal & Daily Token Modal */
#${IDS.modal},
#${IDS.dailyModal} {
  position: fixed;
  inset: 0;
  z-index: 2147483100;
  background: rgba(0, 0, 0, 0.54);
  backdrop-filter: blur(4px);
  display: none;
  align-items: center;
  justify-content: center;
  padding: 20px;
  -webkit-app-region: no-drag;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
#${IDS.modal}.is-open,
#${IDS.dailyModal}.is-open {
  display: flex;
}
#${IDS.modal} *,
#${IDS.dailyModal} * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}
.gn-daily-row {
  padding: 8px 10px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--foreground, #fff) 3%, transparent);
  border: 1px solid color-mix(in srgb, var(--border, #ffffff12) 85%, transparent);
}
.gn-daily-row + .gn-daily-row {
  margin-top: 7px;
}
.gn-daily-row.is-today {
  border-color: color-mix(in srgb, var(--foreground, #fff) 22%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
}
.gn-daily-row-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.gn-daily-date {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 700;
}
.gn-daily-tag {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--foreground, #fff) 9%, transparent);
  color: var(--foreground, #e4e4e7);
}
.gn-daily-bar-wrap {
  margin-top: 6px;
  height: 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--foreground, #fff) 8%, transparent);
  overflow: hidden;
  display: flex;
}
.gn-daily-seg {
  height: 100%;
  transition: width 0.22s ease;
}
.gn-daily-sub {
  margin-top: 5px;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 10px;
  font-size: 10.5px;
  color: var(--muted-foreground, #94a3b8);
}
.gn-daily-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 10.5px;
  color: var(--muted-foreground, #94a3b8);
}
.gn-daily-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  margin-right: 4px;
  vertical-align: middle;
}
.gn-modal-card {
  width: min(760px, 94vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  background: var(--card, var(--background, #141416));
  color: var(--foreground, #ededed);
  border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.56), 0 0 0 1px color-mix(in srgb, var(--foreground, #fff) 4%, transparent);
  -webkit-font-smoothing: antialiased;
  overflow: hidden;
  pointer-events: auto;
}
.gn-modal-head {
  flex-shrink: 0;
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.08));
}
#gn-conv-select option {
  background: var(--card, #18181b);
  color: var(--foreground, #ededed);
}
.gn-modal-body {
  flex: 1 1 auto;
  min-height: 0;
  padding: 14px 16px 18px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--foreground, #fff) 16%, transparent) transparent;
  overscroll-behavior: contain;
  display: block;
}
.gn-modal-body > * + * {
  margin-top: 10px;
}
.gn-stat-cards {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 640px) {
  .gn-stat-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.gn-box {
  padding: 11px 13px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--foreground, #fff) 2.8%, transparent);
  border: 1px solid var(--border, rgba(255, 255, 255, 0.08));
}
.gn-box-title {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: -0.01em;
  margin-bottom: 9px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.gn-row-line {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  padding: 3px 0;
}
.gn-mono {
  font-variant-numeric: tabular-nums;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
`;

    // ---- Formatting helpers ----
    function fmtTok(n) {
      const v = Number(n) || 0;
      if (v <= 0) return '0';
      if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '')}M`;
      if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
      return String(Math.round(v));
    }

    function fmtResetCountdown(isoOrMs) {
      const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
      if (!ms || !Number.isFinite(ms)) return '';
      const diff = Math.max(0, ms - Date.now());
      if (diff <= 0) return '即将重置';
      const mins = Math.floor(diff / 60000);
      const hrs = Math.floor(mins / 60);
      const days = Math.floor(hrs / 24);
      if (days > 0) return `${days}天${hrs % 24}小时后重置`;
      if (hrs > 0) return `${hrs}小时${mins % 60}分后重置`;
      return `${Math.max(1, mins)}分钟后重置`;
    }

    function fmtResetCompact(isoOrMs) {
      const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
      if (!ms || !Number.isFinite(ms)) return '';
      const diff = Math.max(0, ms - Date.now());
      if (diff <= 0) return '即将重置';
      const mins = Math.floor(diff / 60000);
      const hrs = Math.floor(mins / 60);
      const days = Math.floor(hrs / 24);
      if (days > 0) return `${days}d${hrs % 24}h`;
      if (hrs > 0) return `${hrs}h${mins % 60}m`;
      return `${Math.max(1, mins)}m`;
    }

    function fmtResetLabel(isoOrMs, prefix) {
      const compact = fmtResetCompact(isoOrMs);
      if (!compact) return '';
      return compact === '即将重置'
        ? `${prefix ? `${prefix} ` : ''}即将重置`
        : `${prefix ? `${prefix} ` : ''}${compact}重置`;
    }

    function fmtAccountResetStatus(isoOrMs) {
      const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
      if (!ms || !Number.isFinite(ms) || ms <= 0) return { text: '', expired: false };
      const diff = ms - Date.now();
      if (diff <= 0) return { text: '已到刷新时间 / 待同步', expired: true };
      const mins = Math.floor(diff / 60000);
      const hrs = Math.floor(mins / 60);
      const days = Math.floor(hrs / 24);
      const dt = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      const hhmm = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
      const clock = diff >= 86400000 ? `${pad(dt.getMonth() + 1)}/${pad(dt.getDate())} ${hhmm}` : hhmm;
      if (days > 0) return { text: `${days}天${hrs % 24}小时后重置 (${clock})`, expired: false };
      if (hrs > 0) return { text: `${hrs}小时${mins % 60}分后重置 (${clock})`, expired: false };
      return { text: `${Math.max(1, mins)}分钟后重置 (${clock})`, expired: false };
    }

    function fmtRelativeAgo(ms) {
      const n = Number(ms) || 0;
      if (!n || n <= 0) return '';
      const diff = Math.max(0, Date.now() - n);
      const mins = Math.floor(diff / 60000);
      if (mins < 1) return '刚刚';
      if (mins < 60) return `${mins}分钟前`;
      const hrs = Math.floor(mins / 60);
      if (hrs < 24) return `${hrs}小时前`;
      return `${Math.floor(hrs / 24)}天前`;
    }

    function getOtherRememberedAccounts() {
      const list = (hud.state && Array.isArray(hud.state.accountQuotas)) ? hud.state.accountQuotas : [];
      const activeEmail = String((hud.state && hud.state.plan && hud.state.plan.email) || '').trim().toLowerCase();
      return list.filter((a) => {
        if (!a || typeof a.email !== 'string') return false;
        const em = a.email.trim().toLowerCase();
        return em && em !== activeEmail;
      });
    }

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function pctColor(pct, invertForRemaining = false) {
      const val = Number(pct) || 0;
      if (invertForRemaining) {
        if (val <= 15) return '#ef4444';
        if (val <= 35) return '#f59e0b';
        return '#10b981';
      }
      if (val >= 90) return '#ef4444';
      if (val >= 78) return '#f97316';
      if (val >= 62) return '#eab308';
      return '#10b981';
    }

    function isVisibleEl(el) {
      if (!el) return false;
      if (el.isConnected === false) return false;
      if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return false;
      if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
      if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"]')) return false;
      if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
      if (typeof window.getComputedStyle === 'function') {
        try {
          const st = window.getComputedStyle(el);
          if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
        } catch {}
      }
      return true;
    }

    function queryVisibleAll(selector, root) {
      const scope = root || document;
      if (typeof scope.querySelectorAll === 'function') {
        return Array.from(scope.querySelectorAll(selector)).filter((el) => isVisibleEl(el));
      }
      if (typeof scope.querySelector === 'function') {
        const single = scope.querySelector(selector);
        return single && isVisibleEl(single) ? [single] : [];
      }
      return [];
    }

    function hasAnyVisibleEl(selector, root, fromEnd = false) {
      const scope = root || document;
      if (typeof scope.querySelectorAll === 'function') {
        const list = scope.querySelectorAll(selector);
        if (fromEnd) {
          for (let i = list.length - 1; i >= 0; i -= 1) {
            if (isVisibleEl(list[i])) return true;
          }
        } else {
          for (let i = 0; i < list.length; i += 1) {
            if (isVisibleEl(list[i])) return true;
          }
        }
        return false;
      }
      if (typeof scope.querySelector === 'function') {
        const single = scope.querySelector(selector);
        return Boolean(single && isVisibleEl(single));
      }
      return false;
    }

    function findVisibleEl(selector, root) {
      const scope = root || document;
      if (typeof scope.querySelectorAll === 'function') {
        const list = scope.querySelectorAll(selector);
        for (let i = 0; i < list.length; i += 1) {
          if (isVisibleEl(list[i])) return list[i];
        }
        return null;
      }
      if (typeof scope.querySelector === 'function') {
        const single = scope.querySelector(selector);
        return single && isVisibleEl(single) ? single : null;
      }
      return null;
    }

    function detectActiveConvId() {
      const locPath = (window.location && window.location.pathname) ? String(window.location.pathname) : '';
      const locHash = (window.location && window.location.hash) ? String(window.location.hash) : '';
      const urlMatch = (`${locPath} ${locHash}`).match(/\/c\/([0-9a-f-]{8,})/i);
      const urlConvId = urlMatch ? urlMatch[1].toLowerCase() : '';
      const docTitle = typeof document.title === 'string' ? document.title.trim() : '';

      const visibleViews = queryVisibleAll('[data-testid="conversation-view"]');
      let activeView = null;
      if (visibleViews.length > 0) {
        activeView = (urlConvId && visibleViews.find((v) => (v.getAttribute('data-cascade-id') || '').trim().toLowerCase() === urlConvId))
          || visibleViews[visibleViews.length - 1];
      }

      if (activeView) {
        const attr = (activeView.getAttribute('data-cascade-id') || '').trim();
        if (!attr || attr === 'conversation') return '';
        if (/^[0-9a-f-]{8,}$/i.test(attr)) {
          const domId = attr.toLowerCase();
          if (!urlConvId && locPath) {
            const hasViewMsg = hasAnyVisibleEl('[data-testid="user-input-step"], [data-testid="planner-response-text"]', activeView, true);
            if (!hasViewMsg && (!docTitle || docTitle === 'Antigravity')) {
              return '';
            }
          }
          return domId;
        }
      }

      const hasAnyVisibleMsg = hasAnyVisibleEl('[data-testid="user-input-step"], [data-testid="planner-response-text"]', document, true);
      const inputBox = findVisibleEl('[data-testid="agent-input-box"]') || document.querySelector('[data-testid="agent-input-box"]');
      const ancestor = inputBox && typeof inputBox.closest === 'function' ? inputBox.closest('[data-cascade-id]') : null;
      if (ancestor && isVisibleEl(ancestor)) {
        const a = (ancestor.getAttribute('data-cascade-id') || '').trim();
        if (!a || a === 'conversation') return '';
        if (/^[0-9a-f-]{8,}$/i.test(a)) {
          if (!urlConvId && locPath && !hasAnyVisibleMsg && (!docTitle || docTitle === 'Antigravity')) {
            return '';
          }
          return a.toLowerCase();
        }
      }

      if (visibleViews.length === 0 && !hasAnyVisibleMsg && (!docTitle || docTitle === 'Antigravity')) {
        return '';
      }

      return urlConvId;
    }

    function detectDomBusy() {
      return Boolean(document.querySelector('[data-tooltip-id="input-send-button-cancel-tooltip"]'));
    }

    function injectStyles() {
      if (document.getElementById(IDS.style)) return;
      const st = document.createElement('style');
      st.id = IDS.style;
      st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
    }

    // ---- HUD State ----
    const REVIEW_BUBBLE_AUTO_HIDE_MS = 4000;
    const hud = {
      prefs: {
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
        customSounds: { press: '', release: '', complete: '', review: '' },
        customSoundNames: { press: '', release: '', complete: '', review: '' },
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
        anchor: { v: 2, hAnchor: 'right', hDist: 0, vAnchor: 'bottom', vDist: 0 },
        patCount: 0,
        customDialogues: [],
        customFrames: { idle: '', eat: '', grin: '', xd: '', wait: '' }
      },
      frames: {},
      defaultFrames: {},
      builtinSkins: { purple: {}, heterochromia: {} },
      soundsB64: {},
      customAudio: null,
      customSounds: { press: null, release: null, complete: null, review: null },
      activeConvId: '__init__',
      refreshSeq: 0,
      state: null,
      modalOpen: false,
      modalConvId: '',
      modalBreakdown: null,
      modalConvList: [],
      dailyModalOpen: false,
      dailyDays: 14,
      dailyData: null,
      dailyLoading: false,
      dailyModalSeq: 0,
      pollTimer: null,
      // Pet runtime state
      composing: false,
      bubbleStage: 0, // 0 = closed, 1 = quota & context, 2 = dialogue line, 3 = turn-end quota cost (10s), 4 = review/confirm alert
      currentDialogue: '',
      lastDialogueText: '',
      panelMode: '', // '' | 'card' (Image 4) | 'settings' | 'daily'
      settingsNotice: '',
      settingsNoticeTimer: null,
      lastCardHeight: 0,
      dailyPanelData: null,
      dailyPanelLoading: false,
      dailyHeatmapSeq: 0,
      dailySelectedDate: '',
      pokeUntil: 0,
      pokeTimer: null,
      celebrateUntil: 0,
      celebrateTimer: null,
      pokeCombo: 0,
      lastPokeAt: 0,
      wasThinking: false,
      turnBaseline: null,
      turnEndTimer: null,
      turnBubbleTimer: null,
      pokeBubbleTimer: null,
      bubbleFadeTimer: null,
      bubbleHovered: false,
      reviewBubbleTimer: null,
      reviewConfirmRefreshTimer: null,
      patSaveTimer: null,
      patSaveDirty: false,
      turnSummary: null,
      activeReview: null,
      alertedReviewKeys: new Set(),
      dismissedReviewKeys: new Set(),
      reviewClearGrace: new Map(),
      curPose: 'idle',
      nativeSidePane: { active: false, left: 0, rightInset: 0, top: 0, bottom: 0, ts: 0 },
      lastSidePaneInset: 0,
      sidePaneResizeTimer: null,
      sidePaneIpcTimer: null,
      sidePaneLastIpcAt: 0,
      chatPaneResizeObs: null,
      chatPaneObservedEl: null,
      overlayActiveSent: false,
      isDraggingPet: false
    };

    // ---- Web Audio Engine (Pre-decoded IPC buffers + IME guard + Idle Suspend) ----
    const AUDIO_IDLE_MS = 60000;
    const RELEASE_LEAD_MS = 28;
    let audioCtx = null;
    let audioSuspendTimer = null;
    const decodedAudio = Object.create(null);
    const decodingAudio = Object.create(null);
    let lastPressPlayback = { startedAt: 0, duration: 0, key: '' };

    function suspendAudioNow() {
      if (audioSuspendTimer) {
        clearTimeout(audioSuspendTimer);
        audioSuspendTimer = null;
      }
      if (audioCtx && audioCtx.state === 'running') {
        try { audioCtx.suspend(); } catch {}
      }
    }

    function armAudioIdle() {
      if (hudDisposed) return;
      if (audioSuspendTimer) clearTimeout(audioSuspendTimer);
      audioSuspendTimer = setTimeout(() => {
        audioSuspendTimer = null;
        if (hudDisposed) return;
        suspendAudioNow();
      }, AUDIO_IDLE_MS);
    }

    function getAudioCtx(createIfNeeded = true) {
      if (hudDisposed || !hud.prefs.soundEnabled) return null;
      if (!audioCtx && createIfNeeded) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        try {
          audioCtx = new AC({ latencyHint: 'interactive' });
        } catch {
          return null;
        }
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        try { audioCtx.resume(); } catch {}
      }
      if (audioCtx) armAudioIdle();
      return audioCtx;
    }

    function base64ToArrayBuffer(b64) {
      const bin = atob(b64);
      const len = bin.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return bytes.buffer;
    }

    function decodeSoundKey(key, b64) {
      if (hudDisposed || !key || !b64) return Promise.resolve(null);
      if (decodedAudio[key]) return Promise.resolve(decodedAudio[key]);
      if (decodingAudio[key]) return decodingAudio[key];
      const ctx = getAudioCtx(true);
      if (!ctx) return Promise.resolve(null);
      try {
        const rawBuf = base64ToArrayBuffer(b64);
        decodingAudio[key] = new Promise((resolve) => {
          try {
            ctx.decodeAudioData(
              rawBuf,
              (buf) => {
                delete decodingAudio[key];
                if (hudDisposed) {
                  resolve(null);
                  return;
                }
                decodedAudio[key] = buf;
                resolve(buf);
              },
              () => {
                delete decodingAudio[key];
                resolve(null);
              }
            );
          } catch {
            delete decodingAudio[key];
            resolve(null);
          }
        });
        return decodingAudio[key];
      } catch {
        return Promise.resolve(null);
      }
    }

    function getCustomSoundAsset(slot) {
      if (hud.customSounds && hud.customSounds[slot] && hud.customSounds[slot].b64) {
        return hud.customSounds[slot];
      }
      if (slot === 'release' && hud.customAudio && hud.customAudio.b64) {
        return hud.customAudio;
      }
      return null;
    }

    function warmActiveSounds() {
      if (!hud.prefs.soundEnabled) return;
      if (hud.composing) return;
      const set = hud.prefs.soundSet || 'boing';
      if (set === 'custom') {
        const pressAsset = getCustomSoundAsset('press');
        const relAsset = getCustomSoundAsset('release');
        if (pressAsset) void decodeSoundKey('custom_press', pressAsset.b64);
        if (relAsset) void decodeSoundKey('custom_release', relAsset.b64);
      } else {
        const activeSet = ['boing', 'nya', 'duck'].includes(set) ? set : 'boing';
        if (hud.soundsB64[`${activeSet}_press`]) void decodeSoundKey(`${activeSet}_press`, hud.soundsB64[`${activeSet}_press`]);
        if (hud.soundsB64[`${activeSet}_release`]) void decodeSoundKey(`${activeSet}_release`, hud.soundsB64[`${activeSet}_release`]);
      }
      const completeAsset = getCustomSoundAsset('complete');
      if (completeAsset) void decodeSoundKey('custom_complete', completeAsset.b64);
      else if (hud.soundsB64.combo_chime) void decodeSoundKey('combo_chime', hud.soundsB64.combo_chime);
      const reviewAsset = getCustomSoundAsset('review');
      if (reviewAsset) void decodeSoundKey('custom_review', reviewAsset.b64);
      else if (hud.soundsB64.review_alert) void decodeSoundKey('review_alert', hud.soundsB64.review_alert);
    }

    function playOscFallback(kind) {
      if (hudDisposed) return;
      const ctx = getAudioCtx(true);
      if (!ctx) return;
      try {
        const now = ctx.currentTime;
        const vol = Math.max(0, Math.min(1, Number(hud.prefs.volume) || 0.78)) * 0.22;
        if (vol <= 0.001) return;
        if (kind === 'alert') {
          const notes = [880, 1108.73, 1318.51];
          notes.forEach((freq, idx) => {
            const t0 = now + idx * 0.095;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, t0);
            gain.gain.setValueAtTime(0.001, t0);
            gain.gain.linearRampToValueAtTime(vol, t0 + 0.012);
            gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.14);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(t0);
            osc.stop(t0 + 0.15);
          });
          return;
        }
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        if (kind === 'press') {
          osc.frequency.setValueAtTime(340, now);
          osc.frequency.exponentialRampToValueAtTime(240, now + 0.055);
          gain.gain.setValueAtTime(0.001, now);
          gain.gain.linearRampToValueAtTime(vol, now + 0.008);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.065);
        } else {
          osc.frequency.setValueAtTime(520, now);
          osc.frequency.exponentialRampToValueAtTime(860, now + 0.09);
          gain.gain.setValueAtTime(0.001, now);
          gain.gain.linearRampToValueAtTime(vol, now + 0.01);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.15);
        }
      } catch {}
    }

    function playDecodedBuffer(buf, delaySec = 0) {
      if (hudDisposed) return false;
      const ctx = getAudioCtx(true);
      if (!ctx || !buf) return false;
      const vol = Math.max(0, Math.min(1, Number(hud.prefs.volume) ?? 0.78));
      if (vol <= 0.001) return true;
      try {
        const gain = ctx.createGain();
        gain.gain.value = vol;
        gain.connect(ctx.destination);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(gain);
        src.start(delaySec > 0 ? ctx.currentTime + delaySec : 0);
        return true;
      } catch {
        return false;
      }
    }

    function playKeyedSound(key, b64, delaySec = 0, fallbackKind = 'release') {
      if (hudDisposed || !hud.prefs.soundEnabled) return;
      const vol = Math.max(0, Math.min(1, Number(hud.prefs.volume) ?? 0.78));
      if (vol <= 0.001) return;
      if (decodedAudio[key]) {
        playDecodedBuffer(decodedAudio[key], delaySec);
        return;
      }
      if (b64) {
        decodeSoundKey(key, b64).then((buf) => {
          if (hudDisposed || !hud.prefs.soundEnabled) return;
          if (buf) playDecodedBuffer(buf, 0);
          else playOscFallback(fallbackKind);
        });
        return;
      }
      playOscFallback(fallbackKind);
    }

    function playPressSound() {
      if (!hud.prefs.soundEnabled) return;
      const set = hud.prefs.soundSet || 'boing';
      if (set === 'custom') {
        const pressAsset = getCustomSoundAsset('press');
        if (!pressAsset) return;
        const buf = decodedAudio.custom_press;
        if (buf) {
          lastPressPlayback = { startedAt: performance.now(), duration: buf.duration, key: 'custom_press' };
          playDecodedBuffer(buf, 0);
        } else {
          lastPressPlayback = { startedAt: performance.now(), duration: 0.08, key: 'custom_press' };
          playKeyedSound('custom_press', pressAsset.b64, 0, 'press');
        }
        return;
      }
      const key = `${set}_press`;
      const b64 = hud.soundsB64[key];
      const buf = decodedAudio[key];
      if (buf) {
        lastPressPlayback = { startedAt: performance.now(), duration: buf.duration, key };
        playDecodedBuffer(buf, 0);
      } else {
        lastPressPlayback = { startedAt: performance.now(), duration: 0.06, key };
        playKeyedSound(key, b64, 0, 'press');
      }
    }

    function playPokeReleaseSound(isCombo = false) {
      if (!hud.prefs.soundEnabled) return;
      if (isCombo) {
        const completeAsset = getCustomSoundAsset('complete');
        if (completeAsset) {
          playKeyedSound('custom_complete', completeAsset.b64, 0.02, 'release');
          return;
        }
        if (hud.soundsB64.combo_chime) {
          playKeyedSound('combo_chime', hud.soundsB64.combo_chime, 0.02, 'release');
          return;
        }
      }
      let delaySec = 0;
      if (lastPressPlayback.startedAt > 0 && lastPressPlayback.duration > 0) {
        const elapsed = (performance.now() - lastPressPlayback.startedAt) / 1000;
        const remain = lastPressPlayback.duration - elapsed;
        if (remain > 0.005) {
          delaySec = Math.max(0, remain - RELEASE_LEAD_MS / 1000);
        }
      }
      const set = hud.prefs.soundSet || 'boing';
      if (set === 'custom') {
        const relAsset = getCustomSoundAsset('release');
        if (relAsset) {
          playKeyedSound('custom_release', relAsset.b64, delaySec, 'release');
          return;
        }
        if (getCustomSoundAsset('press')) return;
      }
      const activeSet = ['boing', 'nya', 'duck'].includes(set) ? set : 'boing';
      const key = `${activeSet}_release`;
      const b64 = hud.soundsB64[key];
      playKeyedSound(key, b64, delaySec, 'release');
    }

    function playCompletionSound() {
      if (!hud.prefs.soundEnabled || !hud.prefs.completionSound) return;
      const customComplete = getCustomSoundAsset('complete');
      if (customComplete) {
        playKeyedSound('custom_complete', customComplete.b64, 0, 'release');
        return;
      }
      if (hud.soundsB64.combo_chime) {
        playKeyedSound('combo_chime', hud.soundsB64.combo_chime, 0, 'release');
      }
    }

    function playReviewAlertSound() {
      if (!hud.prefs.soundEnabled || hud.prefs.reviewAlertSound === false) return;
      const customReview = getCustomSoundAsset('review');
      if (customReview) {
        playKeyedSound('custom_review', customReview.b64, 0, 'alert');
        return;
      }
      playKeyedSound('review_alert', hud.soundsB64.review_alert, 0, 'alert');
    }

    function previewSoundSlot(slot) {
      if (!hud.prefs.soundEnabled) savePrefsPatch({ soundEnabled: true });
      warmActiveSounds();
      const set = hud.prefs.soundSet || 'boing';
      const activeSet = ['boing', 'nya', 'duck'].includes(set) ? set : 'boing';
      if (slot === 'press') {
        const a = getCustomSoundAsset('press');
        if (a) playKeyedSound('custom_press', a.b64, 0, 'press');
        else playKeyedSound(`${activeSet}_press`, hud.soundsB64[`${activeSet}_press`], 0, 'press');
      } else if (slot === 'release') {
        const a = getCustomSoundAsset('release');
        if (a) playKeyedSound('custom_release', a.b64, 0, 'release');
        else playKeyedSound(`${activeSet}_release`, hud.soundsB64[`${activeSet}_release`], 0, 'release');
      } else if (slot === 'complete') {
        const a = getCustomSoundAsset('complete');
        if (a) playKeyedSound('custom_complete', a.b64, 0, 'release');
        else playKeyedSound('combo_chime', hud.soundsB64.combo_chime, 0, 'release');
      } else if (slot === 'review') {
        const a = getCustomSoundAsset('review');
        if (a) playKeyedSound('custom_review', a.b64, 0, 'alert');
        else playKeyedSound('review_alert', hud.soundsB64.review_alert, 0, 'alert');
      }
    }

    // ---- Shared Conversation Sync ----
    function syncActiveConversation() {
      const nextId = detectActiveConvId();
      if (nextId === hud.activeConvId) return false;
      const prevId = hud.activeConvId;
      hud.activeConvId = nextId;
      hud.refreshSeq += 1;
      if (hud.state) {
        hud.state = { ...hud.state, conv: null };
      }
      hud.modalConvId = nextId;
      hud.modalBreakdown = null;
      hud.wasThinking = false;
      hud.turnBaseline = null;
      if (hud.turnEndTimer) {
        clearTimeout(hud.turnEndTimer);
        hud.turnEndTimer = null;
      }
      updateStatsBar();
      updatePetWidget();
      if (hud.modalOpen) renderObserverModal();
      if (prevId !== '__init__') {
        refreshTelemetry(true);
      }
      return true;
    }

    function savePrefsPatch(patch) {
      const hasExplicitPat = Boolean(patch && Object.prototype.hasOwnProperty.call(patch, 'patCount'));
      const effectivePatch = (!hasExplicitPat && hud.patSaveDirty)
        ? { ...patch, patCount: hud.prefs.patCount }
        : patch;
      if (hud.patSaveTimer) {
        clearTimeout(hud.patSaveTimer);
        hud.patSaveTimer = null;
      }
      hud.patSaveDirty = false;
      hud.prefs = { ...hud.prefs, ...effectivePatch };
      applyPetPositionFromAnchor();
      updateStatsBar();
      updatePetWidget();
      return invokeHud('neko-hud:save-prefs', effectivePatch).then((saved) => {
        if (hudDisposed) return hud.prefs;
        if (saved && typeof saved === 'object') {
          const keepLocalPat = hud.patSaveDirty;
          const localPat = hud.prefs.patCount;
          hud.prefs = { ...hud.prefs, ...saved };
          if (keepLocalPat) hud.prefs.patCount = localPat;
        }
        return hud.prefs;
      }).catch(() => hud.prefs);
    }

    // ---- Component A: Input Stats Bar ----
    function applyStatsBarStyle(barEl) {
      const bar = barEl || document.getElementById(IDS.stats);
      if (!bar) return;
      const fs = Math.max(9, Math.min(16, Number(hud.prefs.statsBarFontSize) || 10.5));
      bar.style.setProperty('--gn-stats-fs', `${fs}px`);
    }

    function mountStatsBarOnly() {
      if (hud.prefs.showStatsBar === false) {
        const old = document.getElementById(IDS.stats);
        if (old) old.remove();
        return false;
      }
      const inputBox = findVisibleEl('[data-testid="agent-input-box"]') || document.querySelector('[data-testid="agent-input-box"]');
      if (!inputBox || !inputBox.parentElement) return false;
      let bar = document.getElementById(IDS.stats);
      if (!bar) {
        bar = document.createElement('div');
        bar.id = IDS.stats;
        bar.title = '点击打开反重力上下文观察窗口';
        bar.addEventListener('click', (e) => {
          e.stopPropagation();
          openObserverModal();
        });
        inputBox.insertAdjacentElement('afterend', bar);
        applyStatsBarStyle(bar);
        return true;
      }
      if (bar.previousElementSibling !== inputBox) {
        inputBox.insertAdjacentElement('afterend', bar);
        applyStatsBarStyle(bar);
        return true;
      }
      applyStatsBarStyle(bar);
      return false;
    }

    function ensureStatsBar() {
      if (hudDisposed) return;
      const created = mountStatsBarOnly();
      if (created || document.getElementById(IDS.stats)) {
        updateStatsBar();
      }
    }

    function updateStatsBar() {
      const bar = document.getElementById(IDS.stats);
      if (!bar) return;
      applyStatsBarStyle(bar);
      const conv = hud.state && hud.state.conv;
      const r = 5;
      const c = 2 * Math.PI * r;
      if (!conv) {
        const emptyHtml = `
          <span class="gn-seg">
            <svg class="gn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 14l4-4"/><circle cx="12" cy="14" r="1.5"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>
            <span>0 轮 0 步</span>
          </span>
          <span class="gn-seg">
            <svg class="gn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>
            <span>0 tok</span>
            <span class="gn-dot-sep">·</span>
            <span>新对话</span>
          </span>
          <span class="gn-seg">
            <svg class="gn-ico" viewBox="0 0 16 16">
              <circle cx="8" cy="8" r="${r}" fill="none" stroke="currentColor" stroke-opacity="0.24" stroke-width="2.2"/>
            </svg>
            <span>0%</span>
          </span>
        `;
        const emptyTip = '当前为新对话或暂无会话记录\n点击打开上下文观察窗口';
        if (bar.title !== emptyTip) bar.title = emptyTip;
        if (bar.innerHTML !== emptyHtml) bar.innerHTML = emptyHtml;
        return;
      }
      const rounds = conv.rounds || 0;
      const steps = conv.steps || 0;
      const speed = conv.tokPerSec > 0 ? `${conv.tokPerSec} tok/s` : '— tok/s';
      const totalStr = `${fmtTok(conv.totalTokens)} tok`;
      const hitStr = (conv.cacheHitPct !== null && conv.cacheHitPct !== undefined) ? `${conv.cacheHitPct}%` : '—';
      const ctxPct = conv.contextPct !== null && conv.contextPct !== undefined ? Math.round(conv.contextPct) : null;
      const ringColor = ctxPct !== null ? pctColor(ctxPct, false) : '#94a3b8';
      const fill = ctxPct !== null ? Math.max(0.04, Math.min(1, ctxPct / 100)) * c : 0;

      const tip = [
        `模型: ${conv.modelLabel || '未知'}`,
        `上下文: ${fmtTok(conv.contextTokens)} / ${conv.contextMaxTokens ? fmtTok(conv.contextMaxTokens) : '?'} (${conv.contextPct ?? '?'}%)`,
        `总用量: 新输入 ${fmtTok(conv.inputTokens)} · 缓存读取 ${fmtTok(conv.cacheReadTokens)} · 输出 ${fmtTok(conv.outputTokens)}`,
        conv.ttftMs ? `首字延迟 TTFT: ${(conv.ttftMs / 1000).toFixed(2)}s` : '',
        '点击打开上下文观察窗口'
      ].filter(Boolean).join('\n');
      if (bar.title !== tip) bar.title = tip;

      const nextHtml = `
        <span class="gn-seg">
          <svg class="gn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 14l4-4"/><circle cx="12" cy="14" r="1.5"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>
          <span>${rounds} 轮 ${steps} 步</span>
          <span class="gn-dot-sep">·</span>
          <span>${speed}</span>
        </span>
        <span class="gn-seg">
          <svg class="gn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>
          <span>${totalStr}</span>
          <span class="gn-dot-sep">·</span>
          <span>缓存命中 ${hitStr}</span>
        </span>
        <span class="gn-seg">
          <svg class="gn-ico" viewBox="0 0 16 16">
            <circle cx="8" cy="8" r="${r}" fill="none" stroke="currentColor" stroke-opacity="0.24" stroke-width="2.2"/>
            ${ctxPct !== null ? `<circle cx="8" cy="8" r="${r}" fill="none" stroke="${ringColor}" stroke-width="2.2" stroke-dasharray="${fill.toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 8 8)" stroke-linecap="round"/>` : ''}
          </svg>
          <span style="color:${ringColor};font-weight:600;">${ctxPct !== null ? ctxPct + '%' : fmtTok(conv.contextTokens)}</span>
          ${conv.compactions > 0 ? `<span class="gn-compact-pill">压缩 ${conv.compactions}次</span>` : ''}
        </span>
      `;
      if (bar.innerHTML !== nextHtml) bar.innerHTML = nextHtml;
    }

    // ---- Component C: Bottom-Right Gemini Catgirl Corner Widget ----
    function computeAnchorFromRect(left, top, size) {
      const vw = Math.max(200, window.innerWidth || 1280);
      const vh = Math.max(200, window.innerHeight || 800);
      const leftDist = Math.max(0, left);
      const rightDist = Math.max(0, vw - (left + size));
      const topDist = Math.max(0, top);
      const bottomDist = Math.max(0, vh - (top + size));
      return {
        v: 2,
        hAnchor: leftDist <= rightDist ? 'left' : 'right',
        hDist: Math.round(Math.min(leftDist, rightDist)),
        vAnchor: topDist <= bottomDist ? 'top' : 'bottom',
        vDist: Math.round(Math.min(topDist, bottomDist))
      };
    }

    function syncNativeOverlayState() {
      const active = !hudDisposed && Boolean(hud.modalOpen || hud.dailyModalOpen || hud.isDraggingPet);
      if (active === hud.overlayActiveSent) return;
      hud.overlayActiveSent = active;
      try {
        invokeHud('neko-hud:set-overlay-active', active).catch(() => {});
      } catch {}
    }

    function getScrollbarInset() {
      if (!hud.prefs.avoidScrollbar) return 0;
      const v = Number(hud.prefs.scrollbarMargin);
      return Number.isFinite(v) ? Math.max(6, Math.min(48, Math.round(v))) : 16;
    }

    function isSidePaneCandidateRect(r, vw, vh, ibRect) {
      if (
        !r ||
        r.width < 160 ||
        r.height < Math.max(180, vh * 0.35) ||
        r.right < vw - 56 ||
        r.width > vw - 180
      ) {
        return false;
      }
      if (ibRect) {
        return r.left >= ibRect.right - 24;
      }
      return r.left >= Math.max(380, vw * 0.32) && r.width <= vw * 0.68;
    }

    function expandToOuterRightPaneLeft(el, baseRect, vw, inputBox, ibRect) {
      let bestLeft = baseRect.left;
      let cur = el && el.parentElement;
      const minAllowedLeft = ibRect ? Math.max(120, ibRect.right - 24) : Math.max(380, vw * 0.32);
      for (let i = 0; i < 6 && cur && cur !== document.body && cur !== document.documentElement; i++) {
        if (inputBox && typeof cur.contains === 'function' && cur.contains(inputBox)) break;
        const pr = cur.getBoundingClientRect();
        if (!pr || pr.width > vw * 0.85 || pr.left < minAllowedLeft || (baseRect.left - pr.left) > 36) break;
        if (pr.right >= vw - 48 && pr.left < bestLeft) bestLeft = pr.left;
        cur = cur.parentElement;
      }
      return bestLeft;
    }

    function isSidePaneElVisible(el) {
      try {
        if (!el || !el.isConnected) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none' || parseFloat(cs.opacity) <= 0.02) {
          return false;
        }
        let cur = el;
        for (let i = 0; i < 32 && cur && cur !== document.body && cur !== document.documentElement; i++) {
          if (cur.hasAttribute && (cur.hasAttribute('hidden') || cur.hasAttribute('inert'))) return false;
          if (cur.getAttribute && (cur.getAttribute('aria-hidden') === 'true' || cur.getAttribute('data-visible') === 'false')) return false;
          const acs = getComputedStyle(cur);
          if (acs.display === 'none' || acs.visibility === 'hidden' || parseFloat(acs.opacity) <= 0.02) return false;
          cur = cur.parentElement;
        }
        const tag = String(el.tagName || '').toUpperCase();
        const isBrowserHole = Boolean(el.hasAttribute && el.hasAttribute('data-browser-hole'));
        if ((tag === 'IFRAME' || tag === 'WEBVIEW' || isBrowserHole) && typeof document.elementFromPoint === 'function') {
          const cx = Math.round(r.left + r.width * 0.5);
          const cy = Math.round(r.top + r.height * 0.5);
          const vw = window.innerWidth || 0;
          const vh = window.innerHeight || 0;
          if (cx > 0 && cy > 0 && cx < vw && cy < vh) {
            const hit = document.elementFromPoint(cx, cy);
            if (
              hit &&
              !isOwnHudNode(hit) &&
              hit !== el &&
              !(typeof el.contains === 'function' && el.contains(hit)) &&
              !(typeof hit.contains === 'function' && hit.contains(el))
            ) {
              return false;
            }
          }
        }
        return true;
      } catch {
        return false;
      }
    }

    function isOwnHudNode(el) {
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(
        el.closest('#' + IDS.petRoot) ||
        el.closest('#' + IDS.modal) ||
        el.closest('#' + IDS.dailyModal) ||
        el.closest('#' + IDS.stats)
      );
    }

    function detectRightSidePane(vw, vh) {
      if (hud.prefs.avoidSidePane === false) {
        return { active: false, left: vw, inset: 0 };
      }
      let bestLeft = Infinity;
      const inputBox = (() => {
        try { return findVisibleEl('[data-testid="agent-input-box"]'); } catch { return null; }
      })();
      const ibRect = (() => {
        if (!inputBox) return null;
        try {
          const r = inputBox.getBoundingClientRect();
          return (r && r.width > 40 && r.height > 20) ? r : null;
        } catch {
          return null;
        }
      })();

      // Signal 1: explicit browser-hole / sidecar / webview / aux-pane elements
      try {
        const els = document.querySelectorAll(
          '[data-browser-hole]:not([data-browser-hole="false"]):not([data-browser-hole=""]), ' +
          '[data-testid="sidecar-iframe-slot"][data-visible="true"], ' +
          'webview, ' +
          'iframe[src^="sidecar://"], ' +
          '[data-testid*="aux-pane" i], ' +
          '[data-testid*="browser-pane" i]'
        );
        for (const el of els) {
          if (!el || isOwnHudNode(el)) continue;
          if (inputBox && typeof el.contains === 'function' && el.contains(inputBox)) continue;
          if (el.hasAttribute && el.hasAttribute('data-browser-hole')) {
            const hv = String(el.getAttribute('data-browser-hole') || '').trim();
            if (!hv || hv === 'false') continue;
          }
          if (!isSidePaneElVisible(el)) continue;
          const r = el.getBoundingClientRect();
          if (isSidePaneCandidateRect(r, vw, vh, ibRect)) {
            const outerLeft = expandToOuterRightPaneLeft(el, r, vw, inputBox, ibRect);
            if ((!ibRect || outerLeft >= ibRect.right - 24) && outerLeft < bestLeft) {
              bestLeft = outerLeft;
            }
          }
        }
      } catch {}

      // Signal 2: universal split-pane geometry anchored on agent-input-box's right-hand sibling
      try {
        if (inputBox && ibRect) {
          let child = inputBox;
          for (let i = 0; i < 16 && child && child.parentElement && child.parentElement !== document.documentElement; i++) {
            const parent = child.parentElement;
            const parentRect = parent.getBoundingClientRect();
            const childRect = child.getBoundingClientRect();
            if (parentRect && childRect && parentRect.right >= vw - 48 && childRect.right < vw - 160 && childRect.height >= vh * 0.45) {
              const siblings = parent.children || [];
              let foundSibling = false;
              for (let j = 0; j < siblings.length; j++) {
                const sib = siblings[j];
                if (!sib || sib === child || isOwnHudNode(sib)) continue;
                if (sib.getAttribute && (sib.getAttribute('data-visible') === 'false' || sib.getAttribute('aria-hidden') === 'true')) continue;
                if (!isSidePaneElVisible(sib)) continue;
                const sibRect = sib.getBoundingClientRect();
                if (sibRect && sibRect.left >= childRect.right - 12 && isSidePaneCandidateRect(sibRect, vw, vh, ibRect)) {
                  const paneEdge = childRect.right <= sibRect.left ? childRect.right : sibRect.left;
                  if (paneEdge < bestLeft) bestLeft = paneEdge;
                  foundSibling = true;
                }
              }
              if (foundSibling) break;
            }
            if (parent === document.body) break;
            child = parent;
          }
        }
      } catch {}

      // Signal 3: authoritative native Electron WebContentsView bounds from main process
      try {
        const ns = hud.nativeSidePane;
        if (ns && ns.active && Number.isFinite(Number(ns.left))) {
          const nativeOuterLeft = Math.max(120, Number(ns.left) - 8);
          const nativeH = (Number(ns.bottom) > Number(ns.top)) ? (Number(ns.bottom) - Number(ns.top)) : vh;
          const nativeRect = {
            left: nativeOuterLeft,
            right: vw,
            width: vw - nativeOuterLeft,
            height: nativeH
          };
          if (isSidePaneCandidateRect(nativeRect, vw, vh, ibRect) && nativeOuterLeft < bestLeft) {
            bestLeft = nativeOuterLeft;
          }
        }
      } catch {}

      if (Number.isFinite(bestLeft) && bestLeft < vw - 160 && (!ibRect || bestLeft >= ibRect.right - 24)) {
        return { active: true, left: Math.round(bestLeft), inset: Math.max(0, Math.round(vw - bestLeft)) };
      }
      return { active: false, left: vw, inset: 0 };
    }

    function getRightEdgeInset(vwArg, vhArg, sizeArg, sideInfoArg) {
      const vw = Math.max(200, vwArg || window.innerWidth || 1280);
      const vh = Math.max(200, vhArg || window.innerHeight || 800);
      const sz = sizeArg || hud.prefs.size || 112;
      const side = sideInfoArg || detectRightSidePane(vw, vh);
      const scroll = getScrollbarInset();
      if (side.active) {
        return Math.min(side.inset + (scroll > 0 ? scroll : 4), Math.max(0, vw - sz));
      }
      return scroll;
    }

    function anchorToLeftTop(anchor, size, sideInfoArg) {
      const vw = Math.max(200, window.innerWidth || 1280);
      const vh = Math.max(200, window.innerHeight || 800);
      const a = anchor || { v: 2, hAnchor: 'right', hDist: 0, vAnchor: 'bottom', vDist: 0 };
      const maxLeft = Math.max(0, vw - size);
      const maxTop = Math.max(0, vh - size);
      const hDist = Math.min(Math.max(0, Number(a.hDist) || 0), maxLeft);
      const vDist = Math.min(Math.max(0, Number(a.vDist) || 0), maxTop);
      if (a.hAnchor === 'left') {
        return {
          left: hDist,
          top: a.vAnchor === 'top' ? vDist : Math.max(0, vh - size - vDist)
        };
      }
      const effHDist = Math.min(Math.max(hDist, getRightEdgeInset(vw, vh, size, sideInfoArg)), maxLeft);
      return {
        left: Math.max(0, vw - size - effHDist),
        top: a.vAnchor === 'top' ? vDist : Math.max(0, vh - size - vDist)
      };
    }

    function updateOrientationClasses(left, top, size, sideInfoArg) {
      const root = document.getElementById(IDS.petRoot);
      if (!root) return;
      const vw = Math.max(200, window.innerWidth || 1280);
      const vh = Math.max(200, window.innerHeight || 800);
      const sideInfo = sideInfoArg || detectRightSidePane(vw, vh);
      const cx = left + size / 2;
      const cy = top + size / 2;
      const isDragging = root.classList.contains('is-dragging');
      let isLeft;
      if (!isDragging && sideInfo && sideInfo.active && hud.prefs.anchor && hud.prefs.anchor.hAnchor === 'right' && (left + size) >= 240) {
        isLeft = false;
      } else {
        const effVw = (sideInfo && sideInfo.active) ? Math.max(size + 40, sideInfo.left) : vw;
        isLeft = cx < effVw * 0.5;
      }
      root.classList.toggle('is-left', isLeft);
      root.classList.toggle('is-top', cy < vh * 0.42);
    }

    function setPetLeftTop(left, top, opts) {
      const root = document.getElementById(IDS.petRoot);
      if (!root) return;
      const sz = hud.prefs.size || 112;
      const vw = Math.max(200, window.innerWidth || 1280);
      const vh = Math.max(200, window.innerHeight || 800);
      const sideInfo = (opts && opts.sideInfo) ? opts.sideInfo : detectRightSidePane(vw, vh);
      const allowOver = Boolean(opts && opts.allowOverSidePane);
      const maxLeft = allowOver
        ? Math.max(0, vw - sz)
        : Math.max(0, vw - sz - getRightEdgeInset(vw, vh, sz, sideInfo));
      const clampedL = Math.min(Math.max(0, Math.round(left)), maxLeft);
      const clampedT = Math.min(Math.max(0, Math.round(top)), Math.max(0, vh - sz));
      root.style.left = `${clampedL}px`;
      root.style.top = `${clampedT}px`;
      root.style.right = 'auto';
      root.style.bottom = 'auto';
      updateOrientationClasses(clampedL, clampedT, sz, sideInfo);
      return { left: clampedL, top: clampedT };
    }

    function applyPetPositionFromAnchor(sideInfoArg) {
      const root = document.getElementById(IDS.petRoot);
      if (!root) return;
      const sz = Math.max(64, Math.min(200, Number(hud.prefs.size) || 112));
      const bs = Math.max(0.65, Math.min(1.6, Number(hud.prefs.bubbleScale) || 1));
      const bfs = Math.max(0.75, Math.min(1.6, Number(hud.prefs.bubbleFontScale) || 1));
      root.style.setProperty('--gn-size', `${sz}px`);
      root.style.setProperty('--gn-bubble-scale', String(bs));
      root.style.setProperty('--gn-bubble-font-scale', String(bfs));
      root.style.opacity = String(Math.max(0.35, Math.min(1, Number(hud.prefs.opacity) ?? 1)));
      const vw = Math.max(200, window.innerWidth || 1280);
      const vh = Math.max(200, window.innerHeight || 800);
      const sideInfo = sideInfoArg || detectRightSidePane(vw, vh);
      hud.lastSidePaneInset = sideInfo.inset;
      const pos = anchorToLeftTop(hud.prefs.anchor, sz, sideInfo);
      setPetLeftTop(pos.left, pos.top, { sideInfo });
    }

    function isThinkingNow() {
      const conv = hud.state && hud.state.conv;
      return detectDomBusy() || Boolean(conv && conv.isThinking);
    }

    function detectDomProjectName() {
      const candidates = [
        '[data-testid="project-header"]',
        '[data-testid="project-selector-trigger"]'
      ];
      for (const sel of candidates) {
        const el = findVisibleEl(sel);
        const txt = el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '';
        if (txt && !/^(Select|Choose|Projects?|选择项目|切换项目)$/i.test(txt)) {
          return txt.slice(0, 60);
        }
      }
      const conv = hud.state && hud.state.conv;
      if (conv && conv.projectName) return String(conv.projectName).trim();
      if (conv && conv.title) return String(conv.title).trim();
      const dt = typeof document.title === 'string' ? document.title.replace(/\s*[-—–|·]\s*Antigravity.*$/i, '').trim() : '';
      return (dt && !/^Antigravity$/i.test(dt)) ? dt : '当前项目';
    }

    function detectDomPendingReview() {
      const activeConvId = detectActiveConvId();
      const convKey = activeConvId || 'win';
      const convTitle = (hud.state && hud.state.conv && hud.state.conv.title) ? String(hud.state.conv.title).trim() : '';
      const projName = detectDomProjectName();

      const makeHit = (kind, label) => ({
        key: `dom:${convKey}:${kind}`,
        convId: activeConvId || '',
        projectName: projName,
        convTitle,
        kind,
        label,
        source: 'dom',
        extraCount: 0
      });

      if (findVisibleEl('[data-testid="inline-permission-card"]')) {
        return makeHit('permission', '权限/命令待确认');
      }
      if (findVisibleEl('[data-testid="ask-question-header-text"], [data-testid="ask-question-option"]')) {
        return makeHit('question', '提问等待主人回答');
      }
      if (findVisibleEl('[data-testid="subagent-approve"]')) {
        return makeHit('permission', '子代理请求批准');
      }
      if (findVisibleEl('[data-testid="interaction-takeover-card"]')) {
        return makeHit('review', '需要主人接管确认');
      }
      const inlineCards = queryVisibleAll('[data-testid="inline-card"]');
      for (const card of inlineCards) {
        if (findVisibleEl('[data-testid="inline-card-submit"], [data-testid="inline-card-next"]', card)) {
          return makeHit('review', '审查需求待确认');
        }
      }
      if (findVisibleEl('[data-testid="webview-prompt-card"], [data-testid="declared-permissions-modal"], [data-testid="computer-permissions-card"], [data-testid="external-link-confirm-modal"], [data-testid="toast-permission"]')) {
        return makeHit('permission', '操作权限待确认');
      }
      const reviewContainers = queryVisibleAll('[data-testid="artifact-card"], [data-testid="bubble-artifact-card"], [data-testid="changed-files-card"]');
      for (const box of reviewContainers) {
        const btns = queryVisibleAll('button', box);
        for (const btn of btns) {
          const txt = String(btn.textContent || '').trim();
          if (/^(Proceed|Approve|Allow|继续|批准|允许|确认)(\s*•.*)?$/i.test(txt)) {
            return makeHit('review', '方案/改动待审查确认');
          }
        }
      }
      return null;
    }

    function isGraceSuppressed(item) {
      if (!item) return false;
      const now = Date.now();
      for (const [k, exp] of hud.reviewClearGrace.entries()) {
        if (exp <= now) hud.reviewClearGrace.delete(k);
      }
      if (item.key && (hud.reviewClearGrace.get(item.key) || 0) > now) return true;
      if (item.convId && (hud.reviewClearGrace.get(`conv:${item.convId}`) || 0) > now) return true;
      return false;
    }

    function resolveActiveReview() {
      if (hud.prefs.reviewAlertEnabled === false) return null;
      const activeConvId = detectActiveConvId();
      const domHit = detectDomPendingReview();
      const rpcList = (hud.state && Array.isArray(hud.state.waitingProjects)) ? hud.state.waitingProjects : [];

      const byConv = new Map();
      for (const raw of rpcList) {
        if (!raw || !raw.convId) continue;
        const item = {
          key: raw.key || `${raw.convId}:${raw.stepIndex ?? 0}`,
          convId: String(raw.convId).trim().toLowerCase(),
          projectName: String(raw.projectName || raw.convTitle || '当前项目').trim(),
          convTitle: String(raw.convTitle || '').trim(),
          kind: raw.kind || 'review',
          label: raw.label || '审查需求待确认',
          source: 'rpc',
          extraCount: 0
        };
        if (!isGraceSuppressed(item)) {
          byConv.set(item.convId, item);
        }
      }

      if (domHit && !isGraceSuppressed(domHit)) {
        const domKeyId = domHit.convId || '__dom__';
        const rpcExisting = domHit.convId ? byConv.get(domHit.convId) : null;
        if (rpcExisting) {
          byConv.set(domKeyId, {
            ...rpcExisting,
            kind: domHit.kind || rpcExisting.kind,
            label: domHit.label || rpcExisting.label,
            projectName: rpcExisting.projectName || domHit.projectName,
            source: 'both'
          });
        } else {
          byConv.set(domKeyId, domHit);
        }
      }

      const uniqueConvs = Array.from(byConv.values());
      if (uniqueConvs.length === 0) return null;

      let chosen = null;
      if (activeConvId && byConv.has(activeConvId)) {
        chosen = byConv.get(activeConvId);
      } else if (byConv.has('__dom__')) {
        chosen = byConv.get('__dom__');
      } else {
        chosen = uniqueConvs[0];
      }

      return {
        ...chosen,
        extraCount: Math.max(0, uniqueConvs.length - 1),
        _allKeys: uniqueConvs.map((x) => x.key),
        _allConvTags: uniqueConvs.filter((x) => x.convId).map((x) => `conv:${x.convId}`)
      };
    }

    function clearReviewBubbleTimer() {
      if (hud.reviewBubbleTimer) {
        clearTimeout(hud.reviewBubbleTimer);
        hud.reviewBubbleTimer = null;
      }
    }

    function syncReviewAlertState() {
      const root = document.getElementById(IDS.petRoot);
      const next = resolveActiveReview();
      const prev = hud.activeReview;
      hud.activeReview = next;

      if (!next) {
        clearReviewBubbleTimer();
        hud.alertedReviewKeys.clear();
        hud.dismissedReviewKeys.clear();
        if (root) root.classList.remove('is-review-alert');
        if (hud.bubbleStage === 4) {
          hud.bubbleStage = 0;
          renderThoughtBubbleContent(false);
        }
        return false;
      }

      // Prune alerted keys for conversations no longer waiting so a future confirmation re-alerts
      const liveSet = new Set([...(next._allKeys || []), ...(next._allConvTags || [])]);
      for (const k of Array.from(hud.alertedReviewKeys)) {
        if (!liveSet.has(k)) {
          hud.alertedReviewKeys.delete(k);
        }
      }

      if (root) root.classList.add('is-review-alert');

      const convTag = next.convId ? `conv:${next.convId}` : '';
      const alreadyAlerted = hud.alertedReviewKeys.has(next.key) || (convTag && hud.alertedReviewKeys.has(convTag));
      const isDismissed = hud.dismissedReviewKeys.has(next.key) || (convTag && hud.dismissedReviewKeys.has(convTag));

      if (!alreadyAlerted) {
        hud.alertedReviewKeys.add(next.key);
        if (convTag) hud.alertedReviewKeys.add(convTag);
        clearTurnBubbleTimer();
        clearReviewBubbleTimer();
        clearPokeBubbleTimer();
        hud.turnSummary = null;
        if (hud.panelMode !== 'settings') {
          hud.bubbleStage = 4;
          renderThoughtBubbleContent(false);
          const autoKey = next.key;
          const autoConvTag = convTag;
          hud.reviewBubbleTimer = setTimeout(() => {
            hud.reviewBubbleTimer = null;
            if (autoKey) hud.dismissedReviewKeys.add(autoKey);
            if (autoConvTag) hud.dismissedReviewKeys.add(autoConvTag);
            if (hud.bubbleStage === 4) {
              hud.bubbleStage = 0;
              renderThoughtBubbleContent(false);
            }
          }, REVIEW_BUBBLE_AUTO_HIDE_MS);
        }
        playReviewAlertSound();
        if (root && typeof root.getBoundingClientRect === 'function') {
          const rect = root.getBoundingClientRect();
          spawnParticles(rect.left + (rect.width || 112) * 0.48, rect.top + (rect.height || 112) * 0.25, true);
        }
      } else if (hud.bubbleStage === 4 && !isDismissed) {
        renderThoughtBubbleContent(false);
      }

      return !prev || prev.key !== next.key || prev.projectName !== next.projectName || prev.extraCount !== next.extraCount;
    }

    function markActiveReviewConfirmed() {
      if (!hud.activeReview) return;
      clearReviewBubbleTimer();
      const now = Date.now();
      const exp = now + 2500;
      const curConvId = detectActiveConvId();
      if (hud.activeReview.key) hud.reviewClearGrace.set(hud.activeReview.key, exp);
      const targetConv = hud.activeReview.convId || curConvId;
      if (targetConv) {
        hud.reviewClearGrace.set(`conv:${targetConv}`, exp);
        hud.reviewClearGrace.set(`dom:${targetConv}:${hud.activeReview.kind || 'review'}`, exp);
      } else {
        hud.reviewClearGrace.set(`dom:win:${hud.activeReview.kind || 'review'}`, exp);
      }

      const belongsToCurrent = !hud.activeReview.convId || !curConvId || hud.activeReview.convId === curConvId;
      if (belongsToCurrent) {
        hud.activeReview = null;
        const root = document.getElementById(IDS.petRoot);
        if (root) root.classList.remove('is-review-alert');
        if (hud.bubbleStage === 4) {
          hud.bubbleStage = 0;
          renderThoughtBubbleContent(false);
        }
      }
      syncReviewAlertState();
      syncThinkingTransition();
      updatePetPoseDom();
      if (hud.reviewConfirmRefreshTimer) clearTimeout(hud.reviewConfirmRefreshTimer);
      hud.reviewConfirmRefreshTimer = setTimeout(() => {
        hud.reviewConfirmRefreshTimer = null;
        if (hudDisposed) return;
        refreshTelemetry(true);
      }, 450);
    }

    function isConfirmControlTarget(target) {
      if (!target || typeof target.closest !== 'function') return false;
      if (target.closest(
        '[data-testid="inline-permission-allow"], [data-testid="inline-permission-deny"], ' +
        '[data-testid="inline-card-submit"], [data-testid="inline-card-skip"], ' +
        '[data-testid="subagent-approve"], [data-testid="subagent-deny"], ' +
        '[data-testid="interaction-continue-button"], [data-testid="interaction-skip-button"], ' +
        '[data-testid="ask-question-option"], [data-testid="ask-question-dismiss-button"], ' +
        '[data-testid="webview-prompt-ok"], [data-testid="webview-prompt-cancel"], ' +
        '[data-testid="declared-permissions-confirm"], [data-testid="computer-permissions-continue"], ' +
        '[data-testid="external-link-confirm-open"], [data-testid="external-link-confirm-cancel"]'
      )) {
        return true;
      }
      const btn = target.closest('button');
      if (btn && typeof btn.closest === 'function' && btn.closest('[data-testid="artifact-card"], [data-testid="bubble-artifact-card"], [data-testid="changed-files-card"]')) {
        const txt = String(btn.textContent || '').trim();
        if (/^(Proceed|Approve|Allow|Reject|Deny|Skip|继续|批准|允许|拒绝|跳过|确认)(\s*•.*)?$/i.test(txt)) {
          return true;
        }
      }
      return false;
    }

    function computePetPose() {
      const now = Date.now();
      if (now < hud.pokeUntil) return 'xd';
      if (hud.activeReview && hud.prefs.reviewAlertEnabled !== false) return 'wait';
      if (now < hud.celebrateUntil) return 'grin';
      if (isThinkingNow()) return 'eat';
      return 'idle';
    }

    function clearTurnBubbleTimer() {
      if (hud.turnBubbleTimer) {
        clearTimeout(hud.turnBubbleTimer);
        hud.turnBubbleTimer = null;
      }
    }

    function clearPokeBubbleTimer() {
      if (hud.pokeBubbleTimer) {
        clearTimeout(hud.pokeBubbleTimer);
        hud.pokeBubbleTimer = null;
      }
    }

    function clearBubbleFadeTimer() {
      if (hud.bubbleFadeTimer) {
        clearTimeout(hud.bubbleFadeTimer);
        hud.bubbleFadeTimer = null;
      }
    }

    function schedulePokeBubbleAutoHide() {
      clearPokeBubbleTimer();
      const rawSec = Number(hud.prefs.bubbleAutoHideSec);
      const autoSec = Number.isFinite(rawSec) ? rawSec : 8;
      if (autoSec <= 0 || hud.bubbleHovered) return;
      if (hud.bubbleStage !== 1 && hud.bubbleStage !== 2) return;
      hud.pokeBubbleTimer = setTimeout(() => {
        hud.pokeBubbleTimer = null;
        if (hud.bubbleHovered) return;
        if (hud.bubbleStage === 1 || hud.bubbleStage === 2) {
          hud.bubbleStage = 0;
          hud.currentDialogue = '';
          renderThoughtBubbleContent(false);
        }
      }, autoSec * 1000);
    }

    function captureTurnBaseline() {
      const { conv, activeGrp, fiveH, weekly } = getQuotaMetrics();
      const used5 = fiveH
        ? (typeof fiveH.usedPct === 'number'
            ? fiveH.usedPct
            : (typeof fiveH.remainingPct === 'number' ? Math.round((100 - fiveH.remainingPct) * 10) / 10 : null))
        : null;
      const usedWeek = weekly
        ? (typeof weekly.usedPct === 'number'
            ? weekly.usedPct
            : (typeof weekly.remainingPct === 'number' ? Math.round((100 - weekly.remainingPct) * 10) / 10 : null))
        : null;
      hud.turnBaseline = {
        convId: hud.activeConvId || (conv && conv.id) || '',
        startedAt: Date.now(),
        totalTokens: conv ? (Number(conv.totalTokens) || 0) : 0,
        groupKey: (activeGrp && activeGrp.key) || '',
        groupLabel: (activeGrp && activeGrp.label) || 'Gemini',
        quota5hUsed: used5,
        quotaWeekUsed: usedWeek
      };
    }

    function scheduleTurnBubbleAutoHide() {
      clearTurnBubbleTimer();
      const rawSec = Number(hud.prefs.turnCostAutoHideSec);
      const turnSec = Number.isFinite(rawSec) ? (rawSec <= 0 ? 0 : Math.min(60, Math.round(rawSec))) : 10;
      if (turnSec <= 0) return;
      if (hud.bubbleStage !== 3) return;
      hud.turnBubbleTimer = setTimeout(() => {
        hud.turnBubbleTimer = null;
        if (hud.bubbleStage === 3) {
          hud.bubbleStage = 0;
          hud.turnSummary = null;
          renderThoughtBubbleContent(false);
        }
      }, turnSec * 1000);
    }

    function showTurnCompletionBubble(summary) {
      if (hud.activeReview || hud.bubbleStage === 4) return;
      clearTurnBubbleTimer();
      clearReviewBubbleTimer();
      clearPokeBubbleTimer();
      hud.turnSummary = summary;
      hud.bubbleStage = 3;
      hud.currentDialogue = '';
      renderThoughtBubbleContent(false);
      scheduleTurnBubbleAutoHide();
    }

    function scheduleTurnCompletionSummary() {
      const base = hud.turnBaseline;
      hud.turnBaseline = null;
      if (!base) return;
      const targetConvId = base.convId || detectActiveConvId();
      if (hud.turnEndTimer) clearTimeout(hud.turnEndTimer);
      hud.turnEndTimer = setTimeout(async () => {
        hud.turnEndTimer = null;
        if (hudDisposed || isThinkingNow()) return;
        const stillOnSameConv = !targetConvId || detectActiveConvId() === targetConvId;
        try {
          const data = await invokeHud('neko-hud:get-state', targetConvId, 'turn-end');
          if (hudDisposed || isThinkingNow()) return;
          if (data && data.ok) {
            if (!targetConvId) data.conv = null;
            if (stillOnSameConv) {
              hud.state = data;
              ensureStatsBar();
              if (hud.modalOpen) renderObserverModal();
              if (hud.dailyModalOpen) loadDailyTokensData(true);
              if (hud.panelMode === 'card') renderTelemetryCard();
              else if (hud.panelMode === 'daily') loadDailyHeatmapData(true);
            }
          }
        } catch {}
        if (hudDisposed || isThinkingNow()) return;

        const { conv, groups, activeGrp, fiveH, weekly } = getQuotaMetrics();
        const matchedGrp = (base.groupKey && groups.find((g) => g.key === base.groupKey)) || activeGrp;
        const mFiveH = matchedGrp && Array.isArray(matchedGrp.buckets)
          ? (matchedGrp.buckets.find((b) => b.windowKind === '5h') || matchedGrp.buckets[0] || fiveH)
          : fiveH;
        const mWeekly = matchedGrp && Array.isArray(matchedGrp.buckets)
          ? (matchedGrp.buckets.find((b) => b.windowKind === 'weekly') || weekly)
          : weekly;

        const after5Used = mFiveH
          ? (typeof mFiveH.usedPct === 'number'
              ? mFiveH.usedPct
              : (typeof mFiveH.remainingPct === 'number' ? Math.round((100 - mFiveH.remainingPct) * 100) / 100 : null))
          : null;
        const afterWeekUsed = mWeekly
          ? (typeof mWeekly.usedPct === 'number'
              ? mWeekly.usedPct
              : (typeof mWeekly.remainingPct === 'number' ? Math.round((100 - mWeekly.remainingPct) * 100) / 100 : null))
          : null;

        const delta5h = (base.quota5hUsed !== null && after5Used !== null)
          ? Math.max(0, Math.round((after5Used - base.quota5hUsed) * 100) / 100)
          : null;
        const deltaWeek = (base.quotaWeekUsed !== null && afterWeekUsed !== null)
          ? Math.max(0, Math.round((afterWeekUsed - base.quotaWeekUsed) * 100) / 100)
          : null;
        const afterTotTok = conv ? (Number(conv.totalTokens) || 0) : base.totalTokens;
        const deltaTokens = Math.max(0, afterTotTok - (base.totalTokens || 0));

        if (targetConvId && (delta5h !== null || deltaWeek !== null || deltaTokens > 0)) {
          invokeHud('neko-hud:record-turn-quota', {
            convId: targetConvId,
            delta5h,
            deltaWeek,
            deltaTokens,
            model: matchedGrp ? String(matchedGrp.label || 'Gemini') : 'Gemini',
            at: Date.now()
          }).catch(() => {});
        }

        if (hud.prefs.turnCostBubble !== false) {
          showTurnCompletionBubble({
            groupShort: matchedGrp ? String(matchedGrp.label || 'Gemini').replace(/\s*models?\s*/gi, '').trim() : 'Gemini',
            delta5h,
            deltaWeek,
            rem5h: mFiveH && typeof mFiveH.remainingPct === 'number' ? mFiveH.remainingPct : null,
            remWeek: mWeekly && typeof mWeekly.remainingPct === 'number' ? mWeekly.remainingPct : null,
            deltaTokens,
            ctxPct: conv && conv.contextPct !== null && conv.contextPct !== undefined ? conv.contextPct : null
          });
        }
      }, 360);
    }

    function syncThinkingTransition() {
      const thinking = isThinkingNow();
      const curConvId = detectActiveConvId();
      if (!hud.wasThinking && thinking) {
        if (hud.turnEndTimer) {
          clearTimeout(hud.turnEndTimer);
          hud.turnEndTimer = null;
        }
        if (!hud.turnBaseline || (hud.turnBaseline.convId || '') !== (curConvId || '')) {
          captureTurnBaseline();
        }
      } else if (hud.wasThinking && !thinking) {
        if (hud.activeReview && (!hud.activeReview.convId || hud.activeReview.convId === curConvId)) {
          hud.wasThinking = false;
          return;
        }
        if (hud.prefs.completionEasterEgg !== false) {
          triggerCelebrate(2400);
          playCompletionSound();
        }
        scheduleTurnCompletionSummary();
      }
      hud.wasThinking = thinking;
    }

    function triggerCelebrate(ms = 2200) {
      hud.celebrateUntil = Date.now() + ms;
      if (hud.celebrateTimer) clearTimeout(hud.celebrateTimer);
      hud.celebrateTimer = setTimeout(() => {
        hud.celebrateTimer = null;
        updatePetPoseDom();
      }, ms + 30);
      updatePetPoseDom();
    }

    function updatePetPoseDom() {
      const root = document.getElementById(IDS.petRoot);
      if (!root) return;
      const pose = computePetPose();
      if (hud.curPose !== pose || root.getAttribute('data-pose') !== pose) {
        hud.curPose = pose;
        root.setAttribute('data-pose', pose);
        const imgs = root.querySelectorAll('.gn-frame');
        for (const img of imgs) {
          img.classList.toggle('is-active', img.getAttribute('data-frame') === pose);
        }
      }
    }

    function getQuotaMetrics() {
      const conv = hud.state && hud.state.conv;
      const quota = hud.state && hud.state.quota;
      const groups = (quota && Array.isArray(quota.groups)) ? quota.groups : [];
      const activeModel = (conv && conv.modelLabel) || '';
      const activeGrp = (activeModel && /claude|gpt/i.test(activeModel)
        ? groups.find((g) => /claude/i.test(g.label))
        : groups.find((g) => /gemini/i.test(g.label) && !/argon/i.test(g.label))) || groups[0] || null;
      const fiveH = activeGrp && Array.isArray(activeGrp.buckets)
        ? (activeGrp.buckets.find((b) => b.windowKind === '5h') || activeGrp.buckets[0] || null)
        : null;
      const weekly = activeGrp && Array.isArray(activeGrp.buckets)
        ? activeGrp.buckets.find((b) => b.windowKind === 'weekly')
        : null;
      return { conv, groups, activeGrp, fiveH, weekly };
    }

    function pickRandomDialogue() {
      const { conv, fiveH, weekly } = getQuotaMetrics();
      const custom = Array.isArray(hud.prefs.customDialogues) ? hud.prefs.customDialogues : [];
      const pool = [...custom, ...BUILTIN_DIALOGUES];
      let chosen = pool[Math.floor(Math.random() * pool.length)] || '好猫猫... ♥';
      if (pool.length > 1 && chosen === hud.lastDialogueText) {
        chosen = pool[(pool.indexOf(chosen) + 1) % pool.length];
      }
      hud.lastDialogueText = chosen;

      const ctxPct = conv && conv.contextPct !== null && conv.contextPct !== undefined ? String(conv.contextPct) : '0';
      const q5h = fiveH && typeof fiveH.remainingPct === 'number' ? String(fiveH.remainingPct) : '—';
      const qWeek = weekly && typeof weekly.remainingPct === 'number' ? String(weekly.remainingPct) : '—';
      return String(chosen)
        .replace(/\{quota_5h\}/g, q5h)
        .replace(/\{quota_week\}/g, qWeek)
        .replace(/\{ctx_pct\}/g, ctxPct)
        .replace(/\{ctx_used\}/g, conv ? fmtTok(conv.contextTokens) : '0')
        .replace(/\{ctx_max\}/g, conv && conv.contextMaxTokens ? fmtTok(conv.contextMaxTokens) : '?')
        .replace(/\{tokens\}/g, conv ? fmtTok(conv.totalTokens) : '0')
        .replace(/\{model\}/g, (conv && conv.modelLabel) || 'Gemini');
    }

    function renderThoughtBubbleContent(withFade = false) {
      const root = document.getElementById(IDS.petRoot);
      if (!root) return;
      root.classList.toggle('is-bubble-open', hud.bubbleStage > 0);
      root.classList.toggle('is-bubble-passthrough', hud.bubbleStage === 4);
      const hit = root.querySelector('.gn-thought-hit');
      if (hud.bubbleStage === 0) {
        clearBubbleFadeTimer();
        if (hit) hit.classList.remove('is-fading');
        return;
      }
      if (!hit) return;

      const buildInner = () => {
        const { conv, activeGrp, fiveH, weekly } = getQuotaMetrics();
        if (hud.bubbleStage === 1) {
          const grpShort = activeGrp ? String(activeGrp.label || 'Gemini').replace(/\s*models?\s*/gi, '').trim() : 'Gemini';
          if (hud.prefs.bubbleStyle !== 'bars') {
            const rem5 = fiveH && typeof fiveH.remainingPct === 'number' ? Math.max(0, Math.min(100, fiveH.remainingPct)) : null;
            const remWeek = weekly && typeof weekly.remainingPct === 'number' ? Math.max(0, Math.min(100, weekly.remainingPct)) : null;
            let heroGrad = 'linear-gradient(135deg, #4338ca, #6366f1)';
            let heroGlow = 'rgba(99, 102, 241, 0.22)';
            let heroSolid = '#4338ca';
            if (rem5 !== null) {
              if (rem5 <= 15) {
                heroGrad = 'linear-gradient(135deg, #dc2626, #f43f5e)';
                heroGlow = 'rgba(239, 68, 68, 0.26)';
                heroSolid = '#dc2626';
              } else if (rem5 <= 35) {
                heroGrad = 'linear-gradient(135deg, #d97706, #f59e0b)';
                heroGlow = 'rgba(245, 158, 11, 0.26)';
                heroSolid = '#d97706';
              } else {
                heroGrad = 'linear-gradient(135deg, #059669, #10b981 55%, #0d9488)';
                heroGlow = 'rgba(16, 185, 129, 0.25)';
                heroSolid = '#059669';
              }
            }
            const heroHtml = rem5 !== null
              ? `<div class="gn-th-q-hero" style="color:${heroSolid};--gn-hero-grad:${heroGrad};--gn-hero-glow:${heroGlow};"><span class="gn-th-q-prefix">剩</span><span class="gn-th-q-num">${esc(rem5)}</span><span class="gn-th-q-unit">%</span></div>`
              : `<div class="gn-th-q-hero" style="color:${heroSolid};--gn-hero-grad:${heroGrad};--gn-hero-glow:${heroGlow};"><span class="gn-th-q-num" style="font-size:calc(20px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));">${esc(conv && conv.contextPct !== null ? `${conv.contextPct}%` : '同步中…')}</span></div>`;
            const barHtml = rem5 !== null
              ? `<div class="gn-th-q-bar"><div class="gn-th-q-bar-fill" style="width:${rem5}%;background:${heroGrad};"></div></div>`
              : '';
            const weekCol = remWeek !== null ? pctColor(remWeek, true) : '#94a3b8';
            const weekHtml = remWeek !== null
              ? `<div class="gn-th-q-week"><span class="gn-th-q-dot" style="background:${weekCol};box-shadow:0 0 6px ${weekCol};"></span><span>周剩余</span><span class="gn-th-q-week-val">${esc(remWeek)}%</span></div>`
              : '';
            return `
              <div class="gn-th-quota-card">
                <div class="gn-th-q-eyebrow"><span class="gn-th-q-star">✦</span><span>${esc(grpShort)} 5h 额度</span></div>
                ${heroHtml}
                ${barHtml}
                ${weekHtml}
              </div>
            `;
          }

          const rem5 = fiveH && typeof fiveH.remainingPct === 'number' ? Math.max(0, Math.min(100, fiveH.remainingPct)) : null;
          const remWeek = weekly && typeof weekly.remainingPct === 'number' ? Math.max(0, Math.min(100, weekly.remainingPct)) : null;
          const ctxPct = conv && typeof conv.contextPct === 'number' ? Math.max(0, Math.min(100, conv.contextPct)) : null;
          const reset5Compact = fiveH ? fmtResetCompact(fiveH.resetMs || fiveH.resetAtIso || fiveH.resetAtMs) : '';
          const resetWeekCompact = weekly ? fmtResetCompact(weekly.resetMs || weekly.resetAtIso || weekly.resetAtMs) : '';

          const renderBarRow = (label, pct, rightText, fillCol) => {
            const w = pct !== null ? pct : 0;
            return `
              <div class="gn-th-bar-row">
                <div class="gn-th-bar-meta">
                  <span>${esc(label)}</span>
                  <span style="color:#000000;">${esc(rightText)}</span>
                </div>
                <div class="gn-th-bar-track">
                  <div class="gn-th-bar-fill" style="width:${w}%;background:${fillCol};"></div>
                </div>
              </div>
            `;
          };

          const col5h = rem5 !== null ? pctColor(rem5, true) : '#94a3b8';
          const text5h = rem5 !== null ? `剩 ${rem5}%${reset5Compact ? ` · ${reset5Compact}` : ''}` : '同步中…';
          const colWeek = remWeek !== null ? pctColor(remWeek, true) : '#94a3b8';
          const textWeek = remWeek !== null ? `剩 ${remWeek}%${resetWeekCompact ? ` · ${resetWeekCompact}` : ''}` : '--';
          const colCtx = ctxPct === null ? '#94a3b8' : (ctxPct >= 80 ? '#ef4444' : (ctxPct >= 55 ? '#f59e0b' : '#3b82f6'));
          const textCtx = conv && ctxPct !== null
            ? `${ctxPct}% (${fmtTok(conv.contextTokens)}/${conv.contextMaxTokens ? fmtTok(conv.contextMaxTokens) : '?'})`
            : '暂无对话';
          const tokStr = conv ? `已用 ${fmtTok(conv.totalTokens)} tok` : '已用 -- tok';
          const tokOpacity = conv ? '1' : '0.45';

          return `
            <div class="gn-th-bars">
              ${renderBarRow('5h 额度', rem5, text5h, col5h)}
              ${renderBarRow('周额度', remWeek, textWeek, colWeek)}
              ${renderBarRow('上下文', ctxPct, textCtx, colCtx)}
            </div>
            <div class="gn-th-hint" style="color:#000000;opacity:${tokOpacity};margin-top:calc(2px * var(--gn-bubble-scale, 1));font-size:calc(9.5px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));line-height:1.1;min-height:calc(11px * var(--gn-bubble-scale, 1) * var(--gn-bubble-font-scale, 1));">${esc(tokStr)}</div>
          `;
        }
        if (hud.bubbleStage === 3 && hud.turnSummary) {
          const ts = hud.turnSummary;
          let heroText = '额度 <0.1%';
          let heroCol = '#10b981';
          if (typeof ts.delta5h === 'number' && ts.delta5h > 0) {
            heroText = `5h -${ts.delta5h}%`;
            heroCol = ts.delta5h >= 5 ? '#ef4444' : '#7c3aed';
          } else if (typeof ts.deltaWeek === 'number' && ts.deltaWeek > 0) {
            heroText = `周 -${ts.deltaWeek}%`;
            heroCol = ts.deltaWeek >= 5 ? '#ef4444' : '#7c3aed';
          }
          const remParts = [];
          if (ts.rem5h !== null) remParts.push(`5h 剩 ${ts.rem5h}%`);
          if (ts.remWeek !== null) remParts.push(`周剩 ${ts.remWeek}%`);
          const tokParts = [];
          if (ts.deltaTokens > 0) tokParts.push(`本轮 +${fmtTok(ts.deltaTokens)} tok`);
          if (ts.ctxPct !== null) tokParts.push(`上下文 ${ts.ctxPct}%`);
          const rawTurnSec = Number(hud.prefs.turnCostAutoHideSec);
          const turnSec = Number.isFinite(rawTurnSec) ? (rawTurnSec <= 0 ? 0 : Math.min(60, Math.round(rawTurnSec))) : 10;
          const turnHint = turnSec <= 0 ? '手动点击关闭' : `${turnSec}秒后自动关闭 · 点击关闭`;
          return `
            <div class="gn-th-label">对话完成 · ${esc(ts.groupShort)}</div>
            <div class="gn-th-hero" style="color:${heroCol};">${esc(heroText)}</div>
            ${remParts.length ? `<div class="gn-th-sub">${esc(remParts.join(' · '))}</div>` : ''}
            ${tokParts.length ? `<div class="gn-th-sub">${esc(tokParts.join(' · '))}</div>` : ''}
            <div class="gn-th-hint">${esc(turnHint)}</div>
          `;
        }
        if (hud.bubbleStage === 4 && hud.activeReview) {
          const r = hud.activeReview;
          const headText = r.extraCount > 0 ? `⚠️ 待确认 (${r.extraCount + 1}个项目)` : '⚠️ 审查确认提醒';
          const detailParts = [r.label || '审查需求待确认'];
          if (r.convTitle && r.convTitle !== r.projectName) {
            detailParts.push(r.convTitle.slice(0, 18));
          }
          return `
            <div class="gn-th-label" style="color:#d97706;">${esc(headText)}</div>
            <div class="gn-th-proj" title="${esc(r.projectName)}">【${esc(r.projectName || '当前项目')}】</div>
            <div class="gn-th-sub" style="color:#1e293b;font-weight:800;">请求主人确认啦！</div>
            <div class="gn-th-sub">${esc(detailParts.join(' · '))}</div>
            <div class="gn-th-hint">4秒后自动收起 · 不遮挡点击</div>
          `;
        }
        const text = hud.currentDialogue || pickRandomDialogue();
        hud.currentDialogue = text;
        return `
          <div class="gn-th-line">${esc(text)}</div>
        `;
      };

      const nextHtml = buildInner();
      clearBubbleFadeTimer();
      hit.classList.remove('is-fading');
      if (hit.__gnHtml !== nextHtml) {
        hit.__gnHtml = nextHtml;
        hit.innerHTML = nextHtml;
        if (withFade) {
          hit.classList.add('is-fading');
          void hit.offsetWidth;
          hit.classList.remove('is-fading');
        }
      }
    }

    function spawnParticles(clientX, clientY, isCombo) {
      if (!document.body) return;
      const glyphs = isCombo ? ['✦', '♥', '✨', '♪', '★'] : ['><', '✦', '♥'];
      const colors = ['#a78bfa', '#f472b6', '#60a5fa', '#fbbf24'];
      const count = isCombo ? 6 : 3;
      for (let i = 0; i < count; i++) {
        const el = document.createElement('span');
        el.className = 'gn-particle';
        el.textContent = glyphs[(i + Math.floor(Math.random() * glyphs.length)) % glyphs.length];
        el.style.color = colors[(i + Math.floor(Math.random() * colors.length)) % colors.length];
        el.style.left = `${Math.round(clientX + (Math.random() - 0.5) * 44)}px`;
        el.style.top = `${Math.round(clientY - 12 + (Math.random() - 0.5) * 20)}px`;
        document.body.appendChild(el);
        setTimeout(() => {
          try { el.remove(); } catch {}
        }, 950);
      }
    }

    function schedulePatCountSave() {
      if (hudDisposed) return;
      hud.patSaveDirty = true;
      if (hud.patSaveTimer) clearTimeout(hud.patSaveTimer);
      hud.patSaveTimer = setTimeout(() => {
        hud.patSaveTimer = null;
        if (hudDisposed || !hud.patSaveDirty) return;
        hud.patSaveDirty = false;
        invokeHud('neko-hud:save-prefs', { patCount: hud.prefs.patCount }).catch(() => {});
      }, 1000);
    }

    function handleCharacterLeftClick(e) {
      const now = Date.now();
      if (now - hud.lastPokeAt <= 1600) {
        hud.pokeCombo += 1;
      } else {
        hud.pokeCombo = 1;
      }
      hud.lastPokeAt = now;

      const isCombo = hud.pokeCombo >= 3;
      if (isCombo) {
        hud.pokeCombo = 0;
        hud.pokeUntil = 0;
        triggerCelebrate(2200);
      } else {
        hud.pokeUntil = now + 1150;
        if (hud.pokeTimer) clearTimeout(hud.pokeTimer);
        hud.pokeTimer = setTimeout(() => {
          hud.pokeTimer = null;
          updatePetPoseDom();
        }, 1170);
      }

      playPokeReleaseSound(isCombo);

      const nextPat = (hud.prefs.patCount || 0) + 1;
      hud.prefs.patCount = nextPat;
      schedulePatCountSave();

      const root = document.getElementById(IDS.petRoot);
      const rect = root ? root.getBoundingClientRect() : null;
      const px = e && Number.isFinite(e.clientX) ? e.clientX : (rect ? rect.left + rect.width * 0.5 : window.innerWidth - 60);
      const py = e && Number.isFinite(e.clientY) ? e.clientY : (rect ? rect.top + rect.height * 0.3 : window.innerHeight - 90);
      spawnParticles(px, py, isCombo);

      // Left-click character cycles: Closed/Alert/TurnEnd -> Stage 1 (Quota) -> Stage 2 (Dialogue) -> Closed
      clearTurnBubbleTimer();
      clearReviewBubbleTimer();
      clearPokeBubbleTimer();
      hud.turnSummary = null;
      if (hud.panelMode) {
        hud.panelMode = '';
        syncPanelVisibility();
      }
      if (hud.bubbleStage === 1) {
        hud.bubbleStage = 2;
        hud.currentDialogue = pickRandomDialogue();
        updatePetPoseDom();
        renderThoughtBubbleContent(true);
        schedulePokeBubbleAutoHide();
      } else if (hud.bubbleStage === 2) {
        hud.bubbleStage = 0;
        hud.currentDialogue = '';
        updatePetPoseDom();
        renderThoughtBubbleContent(false);
      } else {
        const wasOpen = hud.bubbleStage > 0;
        hud.bubbleStage = 1;
        hud.currentDialogue = '';
        updatePetPoseDom();
        renderThoughtBubbleContent(wasOpen);
        schedulePokeBubbleAutoHide();
        refreshTelemetry(true);
      }
    }

    function handleBubbleLeftClick(e) {
      e.stopPropagation();
      if (hud.bubbleStage === 4) {
        return;
      }
      clearTurnBubbleTimer();
      clearReviewBubbleTimer();
      clearPokeBubbleTimer();
      if (hud.bubbleStage === 1) {
        hud.bubbleStage = 2;
        hud.currentDialogue = pickRandomDialogue();
        renderThoughtBubbleContent(true);
        schedulePokeBubbleAutoHide();
      } else {
        hud.bubbleStage = 0;
        hud.currentDialogue = '';
        hud.turnSummary = null;
        renderThoughtBubbleContent(false);
      }
    }

    function syncPanelVisibility() {
      const root = document.getElementById(IDS.petRoot);
      if (!root) return;
      root.classList.toggle('is-panel-open', Boolean(hud.panelMode));
      if (hud.panelMode === 'card') {
        renderTelemetryCard();
      } else if (hud.panelMode === 'settings') {
        renderSettingsPanel();
      } else if (hud.panelMode === 'daily') {
        renderDailyHeatmapPanel();
      }
      renderThoughtBubbleContent(false);
    }

    function renderTelemetryCard() {
      const root = document.getElementById(IDS.petRoot);
      if (!root || hud.panelMode !== 'card') return;
      const panel = root.querySelector('.gn-panel');
      if (!panel) return;

      const conv = hud.state && hud.state.conv;
      const quota = hud.state && hud.state.quota;
      const planName = (hud.state && hud.state.plan && hud.state.plan.planName) || '';
      const activeEmail = (hud.state && hud.state.plan && hud.state.plan.email) || '';
      const otherAccounts = getOtherRememberedAccounts();
      const groups = (quota && Array.isArray(quota.groups)) ? quota.groups : [];
      const pose = computePetPose();
      const poseInfo = pose === 'wait'
        ? { cls: 'is-wait', txt: '请求主人确认中…' }
        : (pose === 'eat'
            ? { cls: 'is-eat', txt: '吃大米思考中…' }
            : (pose === 'xd'
                ? { cls: 'is-xd', txt: '被戳啦 ><' }
                : (pose === 'grin'
                    ? { cls: 'is-grin', txt: '呲牙得意中' }
                    : { cls: '', txt: '待机中' })));

      const ctxTok = conv ? (conv.contextTokens || 0) : 0;
      const ctxMax = conv ? (conv.contextMaxTokens || 0) : 0;
      const ctxPct = conv && conv.contextPct !== null && conv.contextPct !== undefined ? conv.contextPct : 0;
      const ctxCol = pctColor(ctxPct, false);
      const srvGroups = (conv && conv.tokenBreakdown && Array.isArray(conv.tokenBreakdown.groups))
        ? conv.tokenBreakdown.groups
        : [];
      const hitStr = conv && conv.cacheHitPct !== null && conv.cacheHitPct !== undefined ? `${conv.cacheHitPct}%` : '—';

      let quotaHtml = '<div style="font-size:11px;opacity:.65;">正在同步额度数据…</div>';
      if (groups.length > 0) {
        const activeModel = (conv && conv.modelLabel) || '';
        const sorted = [...groups].sort((a, b) => {
          const aMatch = activeModel && /claude|gpt/i.test(activeModel) ? /claude/i.test(a.label) : /gemini/i.test(a.label) && !/argon/i.test(a.label);
          const bMatch = activeModel && /claude|gpt/i.test(activeModel) ? /claude/i.test(b.label) : /gemini/i.test(b.label) && !/argon/i.test(b.label);
          return (bMatch ? 1 : 0) - (aMatch ? 1 : 0);
        });
        quotaHtml = sorted.map((g, idx) => {
          const shortLbl = String(g.label || 'Quota').replace(/\s*models?\s*/gi, '').trim();
          const buckets = Array.isArray(g.buckets) ? g.buckets : [];
          if (idx === 0) {
            return `
              <div style="margin-bottom:6px;">
                <div style="font-size:11px;font-weight:700;margin-bottom:4px;display:flex;justify-content:space-between;gap:6px;">
                  <span>${esc(shortLbl)}</span>
                  ${planName ? `<span style="font-size:10px;opacity:.7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(activeEmail)}">${esc(planName)}</span>` : (activeEmail ? `<span style="font-size:10px;opacity:.65;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(activeEmail)}">${esc(activeEmail)}</span>` : '')}
                </div>
                ${buckets.map((b) => {
                  const rem = typeof b.remainingPct === 'number' ? b.remainingPct : 0;
                  const col = pctColor(rem, true);
                  const reset = fmtResetCountdown(b.resetMs || b.resetAtIso || b.resetAtMs);
                  const winText = b.windowLabel === '5-hour'
                    ? '5h 额度'
                    : (b.windowLabel === 'Weekly' ? '周额度' : (b.windowLabel || 'Quota'));
                  return `
                    <div class="gn-bar-row" style="margin-bottom:4px;">
                      <div class="gn-bar-meta">
                        <span>${esc(winText)}</span>
                        <span class="gn-mono" style="color:${col};font-weight:700;">剩 ${rem}%${reset ? ` · ${esc(reset)}` : ''}</span>
                      </div>
                      <div class="gn-bar-track"><div class="gn-bar-fill" style="width:${Math.max(2, rem)}%;background:${col};"></div></div>
                    </div>`;
                }).join('')}
              </div>`;
          }
          const summaryBits = buckets.map((b) => {
            const rem = typeof b.remainingPct === 'number' ? b.remainingPct : 0;
            const col = pctColor(rem, true);
            const shortWin = b.windowLabel === '5-hour' ? '5h' : (b.windowLabel === 'Weekly' ? '周' : b.windowLabel);
            return `<span class="gn-mono" style="color:${col};">${esc(shortWin)} ${rem}%</span>`;
          }).join(' · ');
          return `
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:10.5px;padding:2px 0;opacity:.88;">
              <span>${esc(shortLbl)}</span>
              <span>${summaryBits || '—'}</span>
            </div>`;
        }).join('');
      }

      const html = `
        <div class="gn-card-head">
          <div class="gn-card-title">
            ${ICONS.sparkle}<span>Gemini 猫娘</span>
            <span class="gn-state-tag ${poseInfo.cls}">${poseInfo.txt}</span>
          </div>
          <div style="display:flex;align-items:center;gap:4px;min-width:0;">
            <span class="gn-mono" style="font-size:10px;color:var(--muted-foreground,#8e8e93);max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc((conv && conv.modelLabel) || '待命')}</span>
            <button type="button" class="gn-icon-btn" data-gn-pet="close-panel" title="关闭">${ICONS.close}</button>
          </div>
        </div>

        <div class="gn-card-sec">
          <div class="gn-card-sec-title">
            <span class="gn-ico-label">${ICONS.layers}<span>上下文长度</span></span>
            <span class="gn-mono" style="color:${conv ? ctxCol : 'inherit'};font-weight:600;">
              ${conv ? `${fmtTok(ctxTok)} / ${ctxMax ? fmtTok(ctxMax) : '?'} (${ctxPct}%)` : '暂无活跃对话'}
            </span>
          </div>
          <div class="gn-bar-track" style="height:4px;">
            <div class="gn-bar-fill" style="width:${conv ? Math.max(2, ctxPct) : 0}%;background:${ctxCol};"></div>
          </div>
          ${conv ? `
            <div class="gn-sub-breakdown">
              ${srvGroups.slice(0, 3).map((g) => `<span>${esc(g.name.replace('System Prompt', '系统').replace('Chat Messages', '对话').replace('Tools', '工具'))}: ${fmtTok(g.numTokens)}</span>`).join('')}
              ${conv.compactions > 0 ? `<span style="color:#f59e0b;font-weight:600;">压缩 ${conv.compactions}次</span>` : ''}
            </div>
          ` : ''}
        </div>

        <div class="gn-card-sec">
          <div class="gn-card-sec-title">
            <span class="gn-ico-label">${ICONS.activity}<span>本对话已使用 Token</span></span>
            <span class="gn-mono" title="${conv ? esc([conv.ttftMs > 0 ? `TTFT ${(conv.ttftMs / 1000).toFixed(1)}s` : '', conv.effectiveTokPerSec > 0 ? `含首字综合 ${conv.effectiveTokPerSec} tok/s` : ''].filter(Boolean).join(' · ')) : ''}">${conv ? `${conv.rounds || 0}轮 ${conv.steps || 0}步${conv.tokPerSec > 0 ? ` · ${conv.tokPerSec} tok/s` : ''}` : '新对话'}</span>
          </div>
          ${conv ? `
            <div class="gn-kv-grid">
              <div class="gn-kv">
                <div class="gn-kv-k">累计总 Token</div>
                <div class="gn-kv-v gn-mono">${fmtTok(conv.totalTokens)} tok</div>
              </div>
              <div class="gn-kv" title="${esc([conv.activeCacheHitPct != null ? `当前窗口 ${conv.activeCacheHitPct}%` : '', conv.latestCacheHitPct != null ? `最近一步 ${conv.latestCacheHitPct}%` : '', conv.cumulativeCacheHitPct != null ? `全程 ${conv.cumulativeCacheHitPct}%` : ''].filter(Boolean).join(' · '))}">
                <div class="gn-kv-k">缓存命中率</div>
                <div class="gn-kv-v gn-mono" style="color:#60a5fa;">${hitStr}${(conv.latestCacheHitPct != null && Math.abs(conv.latestCacheHitPct - (conv.cacheHitPct ?? 0)) >= 2) ? `<span style="font-size:9.5px;font-weight:400;color:var(--muted-foreground,#8e8e93);margin-left:4px;">最新 ${conv.latestCacheHitPct}%</span>` : ''}</div>
              </div>
            </div>
            <div class="gn-sub-breakdown gn-mono">
              <span>新输入 ${fmtTok(conv.inputTokens)}</span>
              <span>· 缓存读 ${fmtTok(conv.cacheReadTokens)}</span>
              <span>· 输出 ${fmtTok(conv.outputTokens)}</span>
            </div>
          ` : '<div style="font-size:11px;opacity:.65;">开始对话后实时统计 Token 用量</div>'}
        </div>

        <div class="gn-card-sec">
          <div class="gn-card-sec-title">
            <span class="gn-ico-label">${ICONS.zap}<span>模型剩余额度</span></span>
            <span style="font-size:10px;opacity:.65;">已被戳 ${hud.prefs.patCount || 0} 次</span>
          </div>
          ${quotaHtml}
          ${otherAccounts.length > 0 ? `
            <div class="gn-other-accounts">
              <div class="gn-other-accounts-title gn-ico-label">${ICONS.users}<span>已记住的其他账号 (${otherAccounts.length})</span></div>
              ${otherAccounts.map((acc) => {
                const ago = fmtRelativeAgo(acc.updatedAtMs);
                const accGroups = Array.isArray(acc.groups) ? acc.groups : [];
                return `
                  <div class="gn-other-acc-card">
                    <div class="gn-other-acc-head">
                      <span class="gn-other-acc-email" title="${esc(acc.email)}${acc.planName ? ' · ' + esc(acc.planName) : ''}">${esc(acc.email)}</span>
                      <span style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                        ${acc.planName ? `<span style="font-size:9.5px;opacity:.65;">${esc(acc.planName)}</span>` : ''}
                        ${ago ? `<span style="font-size:9.5px;opacity:.55;">${esc(ago)}</span>` : ''}
                        <button type="button" class="gn-del-btn" data-gn-forget-account="${esc(acc.email)}" title="移除此账号记录">×</button>
                      </span>
                    </div>
                    ${accGroups.map((g) => {
                      const shortLbl = String(g.label || 'Quota').replace(/\s*models?\s*/gi, '').trim();
                      const buckets = Array.isArray(g.buckets) ? g.buckets : [];
                      return buckets.map((b) => {
                        const rem = typeof b.remainingPct === 'number' ? b.remainingPct : null;
                        if (rem === null) return '';
                        const winShort = b.windowKind === '5h' || b.windowLabel === '5-hour'
                          ? '5h'
                          : (b.windowKind === 'weekly' || b.windowLabel === 'Weekly' ? '周' : (b.windowLabel || ''));
                        const st = fmtAccountResetStatus(b.resetMs || b.resetAtMs || b.resetAtIso);
                        const col = st.expired ? '#10b981' : pctColor(rem, true);
                        return `
                          <div class="gn-other-acc-row">
                            <span style="opacity:.82;white-space:nowrap;">${esc(shortLbl)} ${esc(winShort)}</span>
                            <span class="gn-mono" style="color:${col};text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                              剩 ${rem}%${st.text ? ` · <span class="${st.expired ? 'gn-reset-expired' : ''}">${esc(st.text)}</span>` : ''}
                            </span>
                          </div>`;
                      }).join('');
                    }).join('')}
                  </div>`;
              }).join('')}
            </div>
          ` : ''}
        </div>

        <div class="gn-card-actions">
          <button type="button" class="gn-btn gn-btn-primary" data-gn-pet="open-observer">${ICONS.search}<span>上下文观察窗口</span></button>
          <button type="button" class="gn-btn" data-gn-pet="refresh">${ICONS.refresh}<span>刷新</span></button>
          <button type="button" class="gn-btn" data-gn-pet="open-settings">${ICONS.settings}<span>挂件设置</span></button>
          <button type="button" class="gn-btn" style="flex:0 0 100%;width:100%;" data-gn-pet="open-daily-tokens">${ICONS.calendar}<span>每日 Token 统计</span></button>
        </div>
      `;

      if (panel.__gnCardHtml !== html || panel.getAttribute('data-mode') !== 'card') {
        const prevTop = panel.scrollTop || 0;
        panel.style.minHeight = '';
        panel.style.display = '';
        panel.style.flexDirection = '';
        panel.setAttribute('data-mode', 'card');
        panel.__gnCardHtml = html;
        panel.innerHTML = html;
        panel.scrollTop = prevTop;
      }
      const cardH = panel.offsetHeight;
      if (cardH > 180) hud.lastCardHeight = cardH;
    }

    function isPanelLightTheme(panel) {
      try {
        const bg = window.getComputedStyle(panel).backgroundColor || '';
        const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(bg);
        if (m) {
          const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
          return lum > 140;
        }
      } catch {}
      return false;
    }

    function fmtLocalDateKey(dt) {
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }

    function computeGhLevel(tokens, refMax) {
      const v = Number(tokens) || 0;
      if (v <= 0 || refMax <= 0) return 0;
      const ratio = Math.min(1, Math.sqrt(v / refMax));
      if (ratio <= 0.35) return 1;
      if (ratio <= 0.60) return 2;
      if (ratio <= 0.82) return 3;
      return 4;
    }

    function buildGhDetailHtml(dayObj, fallbackDate) {
      if (!dayObj || (Number(dayObj.totalTokens) || 0) <= 0) {
        const dStr = (dayObj && dayObj.date) || fallbackDate || '—';
        const tag = (dayObj && (dayObj.isToday ? '今天' : (dayObj.isYesterday ? '昨天' : dayObj.weekday))) || '';
        return `
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="gn-mono" style="font-weight:700;">${esc(dStr)}${tag ? ` (${esc(tag)})` : ''}</span>
            <span class="gn-mono" style="opacity:.65;">0 tok</span>
          </div>
          <div style="opacity:.65;margin-top:2px;">当日暂无模型 Token 消耗记录</div>
        `;
      }
      const tag = dayObj.isToday ? '今天' : (dayObj.isYesterday ? '昨天' : dayObj.weekday);
      const hitStr = dayObj.cacheHitPct !== null && dayObj.cacheHitPct !== undefined ? `命中 ${dayObj.cacheHitPct}%` : '';
      const subParts = [
        `新 ${fmtTok(dayObj.inputTokens)}`,
        `缓 ${fmtTok(dayObj.cacheReadTokens)}`,
        `出 ${fmtTok(dayObj.outputTokens)}`,
        hitStr
      ].filter(Boolean);
      return `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <span class="gn-mono" style="font-weight:700;">${esc(dayObj.date)}${tag ? ` (${esc(tag)})` : ''}</span>
          <span class="gn-mono" style="font-weight:800;color:#10b981;">${fmtTok(dayObj.totalTokens)} tok</span>
        </div>
        <div class="gn-mono" style="opacity:.82;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
          ${esc(subParts.join(' · '))}
        </div>
      `;
    }

    async function loadDailyHeatmapData(forceRefresh = false) {
      if (hudDisposed) return;
      const seq = ++hud.dailyHeatmapSeq;
      hud.dailyPanelLoading = true;
      if (hud.panelMode === 'daily') renderDailyHeatmapPanel();
      try {
        const res = await invokeHud('neko-hud:get-daily-tokens', 140, Boolean(forceRefresh));
        if (hudDisposed) return;
        if (seq === hud.dailyHeatmapSeq && res && res.ok) {
          hud.dailyPanelData = res;
        }
      } catch {} finally {
        if (!hudDisposed && seq === hud.dailyHeatmapSeq) {
          hud.dailyPanelLoading = false;
          if (hud.panelMode === 'daily') renderDailyHeatmapPanel();
        }
      }
    }

    function updateDailyHeatmapSelection(dateKey) {
      const root = document.getElementById(IDS.petRoot);
      if (!root || hud.panelMode !== 'daily') return;
      const panel = root.querySelector('.gn-panel');
      if (!panel) return;
      hud.dailySelectedDate = dateKey;

      const cells = panel.querySelectorAll('.gn-gh-cell[data-gn-gh-date]');
      for (const c of cells) {
        c.classList.toggle('is-selected', c.getAttribute('data-gn-gh-date') === dateKey);
      }
      const detailEl = panel.querySelector('#gn-gh-detail');
      if (detailEl) {
        const list = (hud.dailyPanelData && Array.isArray(hud.dailyPanelData.days)) ? hud.dailyPanelData.days : [];
        const hit = list.find((d) => d.date === dateKey) || null;
        detailEl.innerHTML = buildGhDetailHtml(hit, dateKey);
      }
    }

    function renderDailyHeatmapPanel() {
      const root = document.getElementById(IDS.petRoot);
      if (!root || hud.panelMode !== 'daily') return;
      const panel = root.querySelector('.gn-panel');
      if (!panel) return;

      panel.setAttribute('data-mode', 'daily');
      panel.__gnCardHtml = '';
      panel.style.minHeight = hud.lastCardHeight ? `${hud.lastCardHeight}px` : '';
      panel.style.display = 'flex';
      panel.style.flexDirection = 'column';

      const data = hud.dailyPanelData;
      const daysList = (data && Array.isArray(data.days)) ? data.days : [];
      const dayMap = new Map();
      for (const d of daysList) {
        if (d && d.date) dayMap.set(d.date, d);
      }

      const now = new Date();
      const todayKey = fmtLocalDateKey(now);
      const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const todayDow = todayMidnight.getDay(); // 0=Sun..6=Sat
      const WEEKS = 18;
      const startSunday = new Date(todayMidnight.getFullYear(), todayMidnight.getMonth(), todayMidnight.getDate() - todayDow - (WEEKS - 1) * 7);

      const gridCols = [];
      const nonZeroVals = [];
      let gridTotal = 0;
      let activeDaysInGrid = 0;
      const monthMarks = [];
      let lastMonthMarked = -1;

      for (let w = 0; w < WEEKS; w++) {
        const col = [];
        for (let r = 0; r < 7; r++) {
          const dt = new Date(startSunday.getFullYear(), startSunday.getMonth(), startSunday.getDate() + w * 7 + r);
          const dk = fmtLocalDateKey(dt);
          const isFuture = dt.getTime() > todayMidnight.getTime();
          const info = (!isFuture && dayMap.get(dk)) || null;
          const tok = info ? (Number(info.totalTokens) || 0) : 0;
          if (!isFuture) {
            gridTotal += tok;
            if (tok > 0) {
              nonZeroVals.push(tok);
              activeDaysInGrid += 1;
            }
            if (dt.getDate() === 1 || (w === 0 && r === 0)) {
              const mNum = dt.getMonth() + 1;
              if (mNum !== lastMonthMarked) {
                if (monthMarks.length === 0 || w - monthMarks[monthMarks.length - 1].col >= 2) {
                  monthMarks.push({ col: w, label: `${mNum}月` });
                }
                lastMonthMarked = mNum;
              }
            }
          }
          col.push({ dk, isFuture, tok, info });
        }
        gridCols.push(col);
      }

      let refMax = 0;
      if (nonZeroVals.length > 0) {
        const sortedVals = [...nonZeroVals].sort((a, b) => a - b);
        const idx90 = Math.min(sortedVals.length - 1, Math.floor((sortedVals.length - 1) * 0.9));
        refMax = sortedVals.length >= 5 ? sortedVals[idx90] : sortedVals[sortedVals.length - 1];
      }

      const isLight = isPanelLightTheme(panel);
      const palette = isLight
        ? ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39']
        : ['rgba(148, 163, 184, 0.14)', '#0e4429', '#006d32', '#26a641', '#39d353'];

      const selectedKey = hud.dailySelectedDate || todayKey;
      const selectedObj = dayMap.get(selectedKey) || null;
      const todayObj = (data && data.today) || dayMap.get(todayKey) || null;
      const todayTok = todayObj ? (Number(todayObj.totalTokens) || 0) : 0;

      const colsHtml = gridCols.map((col) => `
        <div class="gn-gh-col">
          ${col.map((cell) => {
            if (cell.isFuture) {
              return `<span class="gn-gh-cell is-future"></span>`;
            }
            const lvl = computeGhLevel(cell.tok, refMax);
            const bg = palette[lvl];
            const isSel = cell.dk === selectedKey;
            const titleText = `${cell.dk}: ${fmtTok(cell.tok)} tok`;
            return `<span class="gn-gh-cell ${isSel ? 'is-selected' : ''}" data-gn-gh-date="${esc(cell.dk)}" title="${esc(titleText)}" style="background:${bg};"></span>`;
          }).join('')}
        </div>
      `).join('');

      const monthsHtml = monthMarks.map((m) => `<span class="gn-gh-month" style="left:${m.col * 13}px;">${esc(m.label)}</span>`).join('');

      panel.innerHTML = `
        <div class="gn-card-head">
          <div class="gn-card-title">
            ${ICONS.calendar}<span>每日 Token 统计</span>
            ${hud.dailyPanelLoading ? `<span class="gn-state-tag">同步中…</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:4px;">
            <button type="button" class="gn-chip" data-gn-pet="open-daily-modal" title="打开详细每日 Token 统计窗口" style="padding:2px 7px;">详情</button>
            <button type="button" class="gn-icon-btn" data-gn-pet="refresh-daily" title="刷新">${ICONS.refresh}</button>
            <button type="button" class="gn-icon-btn" data-gn-pet="close-panel" title="关闭">${ICONS.close}</button>
          </div>
        </div>

        <div class="gn-card-sec">
          <div class="gn-kv-grid">
            <div class="gn-kv">
              <div class="gn-kv-k">今日已用</div>
              <div class="gn-kv-v gn-mono" style="color:#10b981;">${fmtTok(todayTok)} tok</div>
            </div>
            <div class="gn-kv">
              <div class="gn-kv-k">近 ${WEEKS} 周累计</div>
              <div class="gn-kv-v gn-mono">${fmtTok(gridTotal)} tok</div>
            </div>
          </div>
        </div>

        <div class="gn-gh-wrap">
          <div class="gn-gh-grid-row">
            <div class="gn-gh-weekdays">
              <span></span>
              <span>一</span>
              <span></span>
              <span>三</span>
              <span></span>
              <span>五</span>
              <span></span>
            </div>
            <div class="gn-gh-cal-col">
              <div class="gn-gh-months">${monthsHtml}</div>
              <div class="gn-gh-weeks">${colsHtml}</div>
            </div>
          </div>
          <div class="gn-gh-legend">
            <span>活跃 ${activeDaysInGrid} 天</span>
            <div class="gn-gh-legend-swatches">
              <span>少</span>
              ${palette.map((c) => `<i class="gn-gh-swatch" style="background:${c};"></i>`).join('')}
              <span>多</span>
            </div>
          </div>
        </div>

        <div class="gn-gh-detail" id="gn-gh-detail">
          ${buildGhDetailHtml(selectedObj, selectedKey)}
        </div>

        <div class="gn-card-actions" style="margin-top:auto;padding-top:10px;">
          <button type="button" class="gn-btn" style="flex:0 0 100%;width:100%;" data-gn-pet="back-card">← 返回</button>
        </div>
      `;
    }

    function renderSettingsPanel() {
      const root = document.getElementById(IDS.petRoot);
      if (!root || hud.panelMode !== 'settings') return;
      const panel = root.querySelector('.gn-panel');
      if (!panel) return;

      const curSize = Math.max(64, Math.min(200, Math.round(Number(hud.prefs.size) || 112)));
      const curBubbleScale = Math.max(0.65, Math.min(1.6, Number(hud.prefs.bubbleScale) || 1));
      const curBubblePct = Math.round(curBubbleScale * 100);
      const curBubbleFontScale = Math.max(0.75, Math.min(1.6, Number(hud.prefs.bubbleFontScale) || 1));
      const curBubbleFontPct = Math.round(curBubbleFontScale * 100);
      const rawAutoHide = Number(hud.prefs.bubbleAutoHideSec);
      const curAutoHide = Number.isFinite(rawAutoHide) ? (rawAutoHide <= 0 ? 0 : Math.min(60, Math.round(rawAutoHide))) : 8;
      const rawTurnAutoHide = Number(hud.prefs.turnCostAutoHideSec);
      const curTurnAutoHide = Number.isFinite(rawTurnAutoHide) ? (rawTurnAutoHide <= 0 ? 0 : Math.min(60, Math.round(rawTurnAutoHide))) : 10;
      const curOpacity = Math.round((hud.prefs.opacity ?? 1) * 100);
      const curVol = Math.round((hud.prefs.volume ?? 0.78) * 100);
      const curSet = hud.prefs.soundSet || 'boing';
      const a = hud.prefs.anchor || { hAnchor: 'right', vAnchor: 'bottom' };
      const curCorner = `${a.vAnchor}-${a.hAnchor}`;
      const csMap = hud.customSounds || {};
      const csPaths = hud.prefs.customSounds || {};
      const csNames = hud.prefs.customSoundNames || {};
      const soundSlotsMeta = [
        ['press', '点下音效'],
        ['release', '松开音效'],
        ['complete', '完成提示音'],
        ['review', '审核提醒音']
      ];
      const hasAnyCustomSound = soundSlotsMeta.some(([k]) => Boolean((csMap[k] && csMap[k].b64) || csPaths[k] || (k === 'release' && hud.prefs.customAudioPath)));
      const curScrollbarMargin = Math.max(6, Math.min(48, Math.round(Number(hud.prefs.scrollbarMargin) || 16)));
      const customDialogues = Array.isArray(hud.prefs.customDialogues) ? hud.prefs.customDialogues : [];
      const cf = hud.prefs.customFrames || {};
      const hasCustomFrame = Boolean(cf.idle || cf.eat || cf.xd || cf.grin || cf.wait);
      const curSkin = hud.prefs.skin === 'heterochromia' ? 'heterochromia' : 'purple';
      const cdpEnabled = hud.prefs.cdpInjectionEnabled !== false;
      const isCdpRuntime = RUNTIME_MODE === 'cdp';
      const modeBadgeClass = isCdpRuntime ? 'is-cdp' : 'is-asar';
      const modeBadgeText = isCdpRuntime ? '当前: CDP 动态注入' : '当前: ASAR 补丁';
      const cdpHintText = cdpEnabled
        ? (isCdpRuntime
            ? '客户端更新后无需重跑 .bat，Sidecar 自动注入挂件（已装 ASAR 补丁时自动优先使用原生补丁）。关闭后当前 CDP 挂件将立即卸载，你随时可在侧边栏「猫猫观察台」顶部重新开启。'
            : '客户端更新后无需重跑 .bat，Sidecar 将自动接管注入挂件（已装 ASAR 补丁时自动优先使用原生补丁）。')
        : '关闭后仅依赖传统 app.asar 补丁；你随时可在此处或侧边栏「猫猫观察台」顶部重新开启。';

      panel.style.minHeight = '';
      panel.style.display = '';
      panel.style.flexDirection = '';
      panel.setAttribute('data-mode', 'settings');
      panel.__gnCardHtml = '';
      panel.innerHTML = `
        <div class="gn-card-head">
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" class="gn-chip" data-gn-pet="back-card" title="返回信息卡片">← 返回</button>
            <span class="gn-card-title">${ICONS.settings}<span>挂件设置</span></span>
          </div>
          <button type="button" class="gn-icon-btn" data-gn-pet="close-panel" title="关闭">${ICONS.close}</button>
        </div>
        ${hud.settingsNotice ? `<div style="margin:6px 0 2px;padding:5px 8px;border-radius:6px;background:rgba(245,158,11,.14);border:1px solid rgba(245,158,11,.38);color:#f59e0b;font-size:10.5px;line-height:1.35;">${esc(hud.settingsNotice)}</div>` : ''}

        <div class="gn-set-row" style="border-top:0;padding-top:4px;">
          <div class="gn-set-label"><span>📏 挂件大小</span><span class="gn-mono" data-gn-val="size">${curSize}px</span></div>
          <input type="range" class="gn-range" min="64" max="200" step="2" value="${curSize}" data-gn-range="size" />
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label"><span>💭 气泡大小</span><span class="gn-mono" data-gn-val="bubbleScale">${curBubblePct}% (${Math.round(222 * curBubbleScale)}×${Math.round(152 * curBubbleScale)})</span></div>
          <div class="gn-chip-row">
            <button type="button" class="gn-chip" data-gn-bubble-step="-0.1" title="缩小气泡">－</button>
            ${[
              [0.8, '小'],
              [1, '默认'],
              [1.2, '大'],
              [1.45, '超大']
            ].map(([sc, lbl]) => `<button type="button" class="gn-chip ${Math.abs(curBubbleScale - sc) < 0.03 ? 'is-active' : ''}" data-gn-bubble-size="${sc}">${lbl}</button>`).join('')}
            <button type="button" class="gn-chip" data-gn-bubble-step="0.1" title="放大气泡">＋</button>
          </div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label"><span>🔠 气泡内字体</span><span class="gn-mono" data-gn-val="bubbleFontScale">${curBubbleFontPct}%</span></div>
          <div class="gn-chip-row">
            <button type="button" class="gn-chip" data-gn-bubble-font-step="-0.1" title="缩小气泡字体">－</button>
            ${[
              [0.85, '小'],
              [1, '默认'],
              [1.15, '中'],
              [1.3, '大'],
              [1.45, '超大']
            ].map(([sc, lbl]) => `<button type="button" class="gn-chip ${Math.abs(curBubbleFontScale - sc) < 0.03 ? 'is-active' : ''}" data-gn-bubble-font="${sc}">${lbl}</button>`).join('')}
            <button type="button" class="gn-chip" data-gn-bubble-font-step="0.1" title="放大气泡字体">＋</button>
          </div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label"><span>⏱️ 互动气泡自动收起</span><span class="gn-mono">${curAutoHide <= 0 ? '不自动关闭' : `${curAutoHide} 秒`}</span></div>
          <div class="gn-input-row" style="align-items:center;">
            <input type="number" class="gn-text-input" min="0" max="60" step="1" value="${curAutoHide}" data-gn-autohide-input="bubbleAutoHideSec" style="max-width:84px;" placeholder="0~60" />
            <span style="font-size:11px;opacity:.75;">秒 (上限60)</span>
            <button type="button" class="gn-chip ${curAutoHide <= 0 ? 'is-active' : ''}" data-gn-autohide-off="bubbleAutoHideSec">不自动关闭</button>
          </div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label"><span>⏱️ 消耗气泡停留时长</span><span class="gn-mono">${curTurnAutoHide <= 0 ? '不自动关闭' : `${curTurnAutoHide} 秒`}</span></div>
          <div class="gn-input-row" style="align-items:center;">
            <input type="number" class="gn-text-input" min="0" max="60" step="1" value="${curTurnAutoHide}" data-gn-autohide-input="turnCostAutoHideSec" style="max-width:84px;" placeholder="0~60" />
            <span style="font-size:11px;opacity:.75;">秒 (上限60)</span>
            <button type="button" class="gn-chip ${curTurnAutoHide <= 0 ? 'is-active' : ''}" data-gn-autohide-off="turnCostAutoHideSec">不自动关闭</button>
          </div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label"><span>📊 气泡显示样式</span><span style="font-size:10px;opacity:.65;">${hud.prefs.bubbleStyle === 'bars' ? '进度条' : '文字描述'}</span></div>
          <div class="gn-chip-row">
            ${[
              ['text', '文字描述'],
              ['bars', '进度条']
            ].map(([st, lbl]) => `<button type="button" class="gn-chip ${(hud.prefs.bubbleStyle || 'text') === st ? 'is-active' : ''}" data-gn-bubble-style="${st}">${lbl}</button>`).join('')}
          </div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label"><span>↗ 快捷打开观察台</span></div>
          <div class="gn-chip-row">
            <button type="button" class="gn-chip ${hud.prefs.pinObserverToolbar ? 'is-active' : ''}" data-gn-pet="toggle-pin-toolbar" title="固定观察台图标到顶部栏">固定顶部栏图标</button>
            <button type="button" class="gn-chip ${(hud.prefs.openSidecarShortcut === 'middle-click' || hud.prefs.openSidecarShortcut === 'both') ? 'is-active' : ''}" data-gn-pet="toggle-middle-sidecar" title="鼠标中键点击猫娘快速打开/关闭侧边观察台">中键快捷打开</button>
          </div>
        </div>

        <div class="gn-set-row" data-gn-sec="injection-mode">
          <div class="gn-set-label">
            <span>🔌 主窗口注入模式</span>
            <span class="gn-mode-badge ${modeBadgeClass}" data-gn-mode-badge="${RUNTIME_MODE}">${modeBadgeText}</span>
          </div>
          <div class="gn-chip-row">
            <button type="button" class="gn-chip ${cdpEnabled ? 'is-active' : ''}" data-gn-pet="toggle-cdp-mode" aria-pressed="${cdpEnabled ? 'true' : 'false'}" title="开启后客户端更新无需重跑 .bat，由 Sidecar 自动注入挂件">⚡ CDP 免补丁动态注入</button>
          </div>
          <div class="gn-mode-note ${cdpEnabled ? '' : 'is-warn'}" data-gn-cdp-hint="1">${cdpHintText}</div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label"><span>👁 不透明度</span><span class="gn-mono" data-gn-val="opacity">${curOpacity}%</span></div>
          <input type="range" class="gn-range" min="35" max="100" step="5" value="${curOpacity}" data-gn-range="opacity" />
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label">
            <span>🎨 默认皮肤</span>
            <span style="font-size:10px;opacity:.65;">${curSkin === 'heterochromia' ? '粉金异瞳' : '经典紫瞳'}</span>
          </div>
          <div class="gn-chip-row">
            ${[
              ['purple', '💜 经典紫瞳'],
              ['heterochromia', '💗💛 粉金异瞳']
            ].map(([id, lbl]) => `<button type="button" class="gn-chip ${curSkin === id ? 'is-active' : ''}" data-gn-skin="${id}">${lbl}</button>`).join('')}
          </div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label">
            <span>🖼️ 自定义形象</span>
            ${hasCustomFrame ? `<button type="button" class="gn-chip" data-gn-pet="reset-frames">↺ 恢复默认</button>` : `<span style="font-size:10px;opacity:.65;">当前: 默认 ${curSkin === 'heterochromia' ? '异瞳猫娘' : '紫瞳猫娘'}</span>`}
          </div>
          <div class="gn-chip-row">
            <button type="button" class="gn-chip ${cf.idle ? 'is-active' : ''}" data-gn-pick-frame="idle">更改主形象${cf.idle ? ' ✓' : ''}</button>
            <button type="button" class="gn-chip ${cf.eat ? 'is-active' : ''}" data-gn-pick-frame="eat">思考差分${cf.eat ? ' ✓' : ''}</button>
            <button type="button" class="gn-chip ${cf.xd ? 'is-active' : ''}" data-gn-pick-frame="xd">戳一戳差分${cf.xd ? ' ✓' : ''}</button>
            <button type="button" class="gn-chip ${cf.grin ? 'is-active' : ''}" data-gn-pick-frame="grin">彩蛋差分${cf.grin ? ' ✓' : ''}</button>
            <button type="button" class="gn-chip ${cf.wait ? 'is-active' : ''}" data-gn-pick-frame="wait">确认差分${cf.wait ? ' ✓' : ''}</button>
          </div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label">
            <span>💬 自定义气泡对话</span>
            <span style="font-size:10px;opacity:.65;">已添加 ${customDialogues.length} 条</span>
          </div>
          <div class="gn-input-row">
            <input id="gn-custom-dialogue-input" type="text" class="gn-text-input" maxlength="120" placeholder="输入自定义气泡台词（支持 {quota_5h} {ctx_pct}）" />
            <button type="button" class="gn-chip is-active" data-gn-pet="add-dialogue">+ 添加对话</button>
          </div>
          ${customDialogues.length > 0 ? `
            <div class="gn-dialogue-list">
              ${customDialogues.map((line, i) => `
                <div class="gn-dialogue-item">
                  <span title="${esc(line)}">${esc(line)}</span>
                  <button type="button" class="gn-del-btn" data-gn-del-dialogue="${i}" title="删除">×</button>
                </div>
              `).join('')}
            </div>
          ` : '<div style="font-size:10px;opacity:.6;margin-top:4px;">添加后在第 2 次摸猫娘头或点击气泡时随机出现</div>'}
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label">
            <span>🔊 戳一下声音</span>
            <button type="button" class="gn-chip ${hud.prefs.soundEnabled ? 'is-active' : ''}" data-gn-pet="toggle-sound">${hud.prefs.soundEnabled ? '已开启' : '已静音'}</button>
          </div>
          <div class="gn-chip-row" style="margin-bottom:6px;">
            ${[
              ['boing', 'Q弹叮咚'],
              ['nya', '软萌喵呜'],
              ['duck', '小黄鸭'],
              ['custom', '自定义']
            ].map(([id, lbl]) => `<button type="button" class="gn-chip ${curSet === id ? 'is-active' : ''}" data-gn-soundset="${id}">${lbl}</button>`).join('')}
          </div>
          <div class="gn-set-label"><span style="font-size:10.5px;opacity:.8;">音量</span><span class="gn-mono" data-gn-val="volume">${curVol}%</span></div>
          <input type="range" class="gn-range" min="0" max="100" step="5" value="${curVol}" data-gn-range="volume" />
          <div class="gn-card-actions" style="margin-top:6px;">
            <button type="button" class="gn-btn" data-gn-pet="test-sound">▶ 试听当前戳音</button>
          </div>
          <div class="gn-set-label" style="margin-top:8px;">
            <span style="font-size:10.5px;opacity:.88;">🎵 自定义各场景音效</span>
            ${hasAnyCustomSound ? `<button type="button" class="gn-chip" data-gn-pet="reset-audio-all">↺ 全部恢复默认</button>` : `<span style="font-size:9.5px;opacity:.6;">支持 wav/mp3/ogg 等</span>`}
          </div>
          <div class="gn-sound-list">
            ${soundSlotsMeta.map(([slot, label]) => {
              const asset = csMap[slot];
              const pathStr = csPaths[slot] || (slot === 'release' ? hud.prefs.customAudioPath : '');
              const isSet = Boolean((asset && asset.b64) || pathStr);
              const fileLabel = isSet
                ? ((asset && asset.name) || csNames[slot] || String(pathStr).split(/[\\/]/).pop() || '已设置')
                : '默认';
              return `
                <div class="gn-sound-item">
                  <div class="gn-sound-meta">
                    <span style="white-space:nowrap;font-weight:600;">${label}</span>
                    <span class="gn-sound-name" title="${esc(fileLabel)}">${esc(fileLabel)}</span>
                  </div>
                  <div class="gn-sound-actions">
                    <button type="button" class="gn-chip ${isSet ? 'is-active' : ''}" data-gn-pick-audio="${slot}">选择</button>
                    <button type="button" class="gn-chip" data-gn-test-audio="${slot}" title="试听${label}">▶</button>
                    ${isSet ? `<button type="button" class="gn-del-btn" data-gn-reset-audio="${slot}" title="恢复默认${label}">×</button>` : ''}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
          <div style="font-size:9.5px;opacity:.6;margin-top:4px;">点下/松开音在「自定义」声音包生效；完成/审核音设置后全局生效</div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label">
            <span>📊 输入框下方统计栏</span>
            <button type="button" class="gn-chip ${hud.prefs.showStatsBar !== false ? 'is-active' : ''}" data-gn-pet="toggle-statsbar">${hud.prefs.showStatsBar !== false ? '显示中' : '已隐藏'}</button>
          </div>
          <div class="gn-set-label" style="margin-top:4px;">
            <span>⚠️ 审查/确认提醒</span>
            <button type="button" class="gn-chip ${hud.prefs.reviewAlertEnabled !== false ? 'is-active' : ''}" data-gn-pet="toggle-review-alert">${hud.prefs.reviewAlertEnabled !== false ? '已开启' : '已关闭'}</button>
          </div>
          <div class="gn-set-label" style="margin-top:4px;">
            <span>🔔 确认提醒音效</span>
            <button type="button" class="gn-chip ${hud.prefs.reviewAlertSound !== false ? 'is-active' : ''}" data-gn-pet="toggle-review-sound">${hud.prefs.reviewAlertSound !== false ? '已开启' : '已关闭'}</button>
          </div>
          <div class="gn-set-label" style="margin-top:4px;">
            <span>💬 对话完成额度气泡 (10s)</span>
            <button type="button" class="gn-chip ${hud.prefs.turnCostBubble !== false ? 'is-active' : ''}" data-gn-pet="toggle-turn-bubble">${hud.prefs.turnCostBubble !== false ? '已开启' : '已关闭'}</button>
          </div>
          <div class="gn-set-label" style="margin-top:4px;">
            <span>😄 思考完呲牙笑彩蛋</span>
            <button type="button" class="gn-chip ${hud.prefs.completionEasterEgg !== false ? 'is-active' : ''}" data-gn-pet="toggle-easter">${hud.prefs.completionEasterEgg !== false ? '已开启' : '已关闭'}</button>
          </div>
          <div class="gn-set-label" style="margin-top:4px;">
            <span>🔔 思考完提示音</span>
            <button type="button" class="gn-chip ${hud.prefs.completionSound ? 'is-active' : ''}" data-gn-pet="toggle-done-sound">${hud.prefs.completionSound ? '已开启' : '已关闭'}</button>
          </div>
        </div>

        <div class="gn-set-row">
          <div class="gn-set-label"><span>📍 贴边停靠角落 (支持直接拖拽)</span></div>
          <div class="gn-chip-row">
            ${[
              ['bottom-right', '右下角'],
              ['bottom-left', '左下角'],
              ['top-right', '右上角'],
              ['top-left', '左上角']
            ].map(([k, lbl]) => `<button type="button" class="gn-chip ${curCorner === k ? 'is-active' : ''}" data-gn-corner="${k}">${lbl}</button>`).join('')}
          </div>
          <div class="gn-set-label" style="margin-top:8px;">
            <span>📐 避让右侧边栏</span>
            <button type="button" class="gn-chip ${hud.prefs.avoidSidePane !== false ? 'is-active' : ''}" data-gn-pet="toggle-avoid-side-pane">${hud.prefs.avoidSidePane !== false ? '已开启' : '已关闭'}</button>
          </div>
          ${hud.prefs.avoidSidePane !== false ? `<div class="gn-set-hint" style="font-size:10px;opacity:.7;margin-top:2px;">打开浏览器/侧边栏时自动左移至对话区边缘，避免互相遮挡</div>` : ''}
          <div class="gn-set-label" style="margin-top:8px;">
            <span>↔️ 避让右侧滚动条</span>
            <button type="button" class="gn-chip ${hud.prefs.avoidScrollbar ? 'is-active' : ''}" data-gn-pet="toggle-avoid-scrollbar">${hud.prefs.avoidScrollbar ? '已开启' : '已关闭'}</button>
          </div>
          ${hud.prefs.avoidScrollbar ? `
            <div class="gn-set-label" style="margin-top:4px;"><span style="font-size:10.5px;opacity:.8;">右侧留白距离</span><span class="gn-mono" data-gn-val="scrollbarMargin">${curScrollbarMargin}px</span></div>
            <input type="range" class="gn-range" min="6" max="48" step="2" value="${curScrollbarMargin}" data-gn-range="scrollbarMargin" />
          ` : ''}
        </div>
      `;
    }

    function showSettingsNotice(msg) {
      if (hud.settingsNoticeTimer) {
        clearTimeout(hud.settingsNoticeTimer);
        hud.settingsNoticeTimer = null;
      }
      hud.settingsNotice = String(msg || '').slice(0, 140);
      if (hud.panelMode === 'settings') renderSettingsPanel();
      if (hud.settingsNotice) {
        hud.settingsNoticeTimer = setTimeout(() => {
          hud.settingsNoticeTimer = null;
          hud.settingsNotice = '';
          if (hud.panelMode === 'settings') renderSettingsPanel();
        }, 4500);
      }
    }

    function applyBuiltinSkinFrames(skinId) {
      const skin = skinId === 'heterochromia' ? 'heterochromia' : 'purple';
      const skinMap = (hud.builtinSkins && hud.builtinSkins[skin]) || {};
      const fallbackMap = (hud.builtinSkins && hud.builtinSkins.purple) || {};
      const cf = hud.prefs.customFrames || {};
      for (const k of ['idle', 'eat', 'grin', 'xd', 'wait']) {
        const defSrc = skinMap[k] || fallbackMap[k] || hud.defaultFrames[k] || '';
        if (defSrc) hud.defaultFrames[k] = defSrc;
        if (!cf[k] && defSrc) {
          hud.frames[k] = defSrc;
        }
      }
      updatePetFrameSrcs();
    }

    function updatePetFrameSrcs() {
      const root = document.getElementById(IDS.petRoot);
      if (!root) return;
      const imgs = root.querySelectorAll('.gn-frame');
      for (const img of imgs) {
        const k = img.getAttribute('data-frame');
        const src = hud.frames[k] || hud.frames.idle || hud.defaultFrames[k] || hud.defaultFrames.idle || '';
        if (src && img.getAttribute('src') !== src) {
          img.setAttribute('src', src);
        }
      }
    }

    function updatePetWidget() {
      const root = document.getElementById(IDS.petRoot);
      if (!root) return;
      syncReviewAlertState();
      syncThinkingTransition();
      updatePetPoseDom();
      if (hud.bubbleStage > 0) {
        renderThoughtBubbleContent(false);
      }
      if (hud.panelMode === 'card') {
        renderTelemetryCard();
      }
    }

    function mountPetWidget() {
      if (hud.prefs.enabled === false) {
        const old = document.getElementById(IDS.petRoot);
        if (old) old.remove();
        return;
      }
      if (document.getElementById(IDS.petRoot) || !document.body) return;

      const root = document.createElement('div');
      root.id = IDS.petRoot;
      root.setAttribute('data-pose', 'idle');

      const frameKeys = ['idle', 'eat', 'grin', 'xd', 'wait'];
      const framesHtml = frameKeys.map((k) => {
        const src = hud.frames[k] || hud.frames.idle || hud.defaultFrames[k] || hud.defaultFrames.idle || '';
        return `<img class="gn-frame ${k === 'idle' ? 'is-active' : ''}" data-frame="${k}" alt="Gemini Neko ${k}" draggable="false" ${src ? `src="${src}"` : ''} />`;
      }).join('');

      root.innerHTML = `
        <div class="gn-stage">
          <div class="gn-thought-wrap">
            <svg class="gn-thought-svg" viewBox="0 0 222 152" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
              <defs>
                <linearGradient id="gn-th-fill" x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stop-color="#ffffff" />
                  <stop offset="68%" stop-color="#fafbff" />
                  <stop offset="100%" stop-color="#eef2ff" />
                </linearGradient>
                <linearGradient id="gn-th-stroke" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stop-color="#6366f1" />
                  <stop offset="50%" stop-color="#3730a3" />
                  <stop offset="100%" stop-color="#4f46e5" />
                </linearGradient>
              </defs>
              <ellipse class="gn-th-outline" cx="111" cy="57" rx="102" ry="50" fill="url(#gn-th-fill)" stroke="url(#gn-th-stroke)" stroke-width="2" />
              <ellipse cx="111" cy="57" rx="99.5" ry="47.5" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="1.2" />
              <path class="gn-th-sparkle" d="M36 28 Q36 33 41 33 Q36 33 36 38 Q36 33 31 33 Q36 33 36 28 Z" fill="#a5b4fc" opacity="0.6" />
              <path class="gn-th-sparkle" d="M188 73 Q188 77 192 77 Q188 77 188 81 Q188 77 184 77 Q188 77 188 73 Z" fill="#c4b5fd" opacity="0.55" />
              <ellipse class="gn-th-outline" cx="150" cy="116" rx="11" ry="7.5" fill="url(#gn-th-fill)" stroke="url(#gn-th-stroke)" stroke-width="1.6" />
              <ellipse class="gn-th-outline" cx="168" cy="134" rx="7" ry="5" fill="url(#gn-th-fill)" stroke="url(#gn-th-stroke)" stroke-width="1.5" />
            </svg>
            <div class="gn-thought-hit"></div>
          </div>

          <div class="gn-panel"></div>

          <div class="gn-avatar-btn" role="button" aria-label="Gemini 猫娘挂件" title="">
            <div class="gn-avatar-flip">
              <div class="gn-avatar-anim">
                ${framesHtml}
              </div>
            </div>
          </div>
        </div>
      `;

      document.body.appendChild(root);
      applyPetPositionFromAnchor();

      const avatarBtn = root.querySelector('.gn-avatar-btn');
      const thoughtHit = root.querySelector('.gn-thought-hit');

      // Right-click on character toggles Image 4 telemetry card (with standalone Settings button)
      avatarBtn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (hud.panelMode) {
          hud.panelMode = '';
        } else {
          hud.panelMode = 'card';
          if (hud.bubbleStage > 0 && hud.bubbleStage !== 4) {
            clearTurnBubbleTimer();
            clearPokeBubbleTimer();
            hud.bubbleStage = 0;
            hud.turnSummary = null;
          }
          refreshTelemetry(true);
        }
        syncPanelVisibility();
      });

      // Bubble left-click: Stage 1 -> Stage 2 (dialogue) -> Close; hover pauses auto-hide
      if (thoughtHit) {
        thoughtHit.addEventListener('click', (e) => {
          handleBubbleLeftClick(e);
        });
        thoughtHit.addEventListener('mouseenter', () => {
          hud.bubbleHovered = true;
          clearPokeBubbleTimer();
        });
        thoughtHit.addEventListener('mouseleave', () => {
          hud.bubbleHovered = false;
          schedulePokeBubbleAutoHide();
        });
      }

      // Pointer drag + quarter-edge snap (flush 0px!) + Q-elastic press/poke
      let drag = null;

      avatarBtn.addEventListener('focus', () => {
        try { avatarBtn.blur(); } catch {}
      });

      let sidecarToggleSeq = 0;

      function isInsideOwnHud(el) {
        if (!el || !el.closest) return false;
        return Boolean(
          el.closest('#' + IDS.petRoot) ||
          el.closest('#' + IDS.modal) ||
          el.closest('#' + IDS.dailyModal) ||
          el.closest('#' + IDS.stats)
        );
      }

      function isElementVisible(el) {
        try {
          if (!el || !el.isConnected) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const cs = getComputedStyle(el);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
        } catch {
          return false;
        }
      }

      function findVisibleObserverIframe() {
        try {
          const slot = document.querySelector(
            '[data-testid="sidecar-iframe-slot"][data-sidecar-id*="gemini-neko-cockpit" i][data-visible="true"], ' +
            '[data-testid="sidecar-iframe-slot"][data-sidecar-url*="neko-cockpit" i][data-visible="true"]'
          );
          if (slot && isElementVisible(slot)) {
            return slot.querySelector('iframe') || slot;
          }
          const frames = document.querySelectorAll('iframe');
          for (const fr of frames) {
            const hay = [
              fr.getAttribute('src') || fr.src || '',
              fr.getAttribute('title') || '',
              fr.getAttribute('aria-label') || '',
              fr.getAttribute('name') || ''
            ].join(' ');
            if (!/neko-cockpit|gemini-neko-cockpit|观察/i.test(hay)) continue;
            const r = fr.getBoundingClientRect();
            const cs = getComputedStyle(fr);
            if (r.width > 50 && r.height > 50 && cs.visibility !== 'hidden' && cs.display !== 'none') {
              return fr;
            }
          }
        } catch {}
        return null;
      }

      function findPinnedTitlebarShortcut() {
        try {
          const els = document.querySelectorAll(
            '[data-testid="titlebar-extension-shortcut"][data-sidecar-id*="gemini-neko-cockpit" i], ' +
            '[data-testid="titlebar-extension-shortcut"][data-sidecar-path*="ui.html" i]'
          );
          for (const el of els) {
            if (!isInsideOwnHud(el) && isElementVisible(el)) return el;
          }
        } catch {}
        return null;
      }

      function findObserverTabControl() {
        const destructiveRe = /close|关闭|remove|delete|uninstall|卸载|删除/i;
        const exactTitles = new Set(['上下文与额度观察', 'Gemini 猫娘观察台']);
        try {
          const tabs = document.querySelectorAll('[role="tab"]');
          for (const el of tabs) {
            if (isInsideOwnHud(el) || !isElementVisible(el)) continue;
            const txt = (el.textContent || '').trim();
            const aria = (el.getAttribute('aria-label') || '').trim();
            const title = (el.getAttribute('title') || '').trim();
            if (destructiveRe.test(aria) || destructiveRe.test(title)) continue;
            if (exactTitles.has(txt) || exactTitles.has(aria) || exactTitles.has(title)) {
              return el;
            }
          }
        } catch {}
        return null;
      }

      function findRenderedSidecarChatPill() {
        const visibleHref = [];
        const anyHref = [];
        try {
          const hrefEls = document.querySelectorAll(
            'a[href*="sidecar://gemini-neko-cockpit" i], a[href*="neko-cockpit/ui.html" i], ' +
            '[data-href*="sidecar://gemini-neko-cockpit" i], [data-url*="sidecar://gemini-neko-cockpit" i]'
          );
          for (const el of hrefEls) {
            if (isInsideOwnHud(el)) continue;
            if (el.closest && el.closest('pre, code')) continue;
            if (isElementVisible(el)) visibleHref.push(el);
            else anyHref.push(el);
          }
          if (visibleHref.length) return visibleHref[visibleHref.length - 1];
          if (anyHref.length) return anyHref[anyHref.length - 1];
        } catch {}
        return null;
      }

      function findObserverTabCloseButton() {
        const exactTitles = new Set(['上下文与额度观察', 'Gemini 猫娘观察台']);
        const titleRe = /上下文与额度观察|Gemini\s*猫娘观察台/;
        const closeSel = 'button[aria-label*="Close" i], button[aria-label*="关闭"], button[title*="Close" i], button[title*="关闭"]';
        try {
          const candidates = document.querySelectorAll('[role="tab"], [data-testid="plugin-view-title-bar"], button, span, div');
          for (const el of candidates) {
            if (isInsideOwnHud(el)) continue;
            const txt = (el.textContent || '').trim();
            const aria = (el.getAttribute('aria-label') || '').trim();
            const title = (el.getAttribute('title') || '').trim();
            if (txt.length > 48 && !aria && !title) continue;
            const matched =
              exactTitles.has(txt) ||
              exactTitles.has(aria) ||
              exactTitles.has(title) ||
              (txt.length <= 32 && titleRe.test(txt)) ||
              titleRe.test(aria) ||
              titleRe.test(title);
            if (!matched) continue;
            const tabRoot = el.closest ? (el.closest('[role="tab"]') || el.closest('[data-testid="plugin-view-title-bar"]')) : null;
            const scope = tabRoot || el.parentElement || el;
            const closeBtn = scope && scope.querySelector ? scope.querySelector(closeSel) : null;
            if (closeBtn && !isInsideOwnHud(closeBtn)) return closeBtn;
          }
        } catch {}
        return null;
      }

      const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      function dispatchPointerClick(el) {
        try {
          const r = el.getBoundingClientRect();
          const cx = Math.round(r.left + r.width / 2);
          const cy = Math.round(r.top + r.height / 2);
          const common = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: cx,
            clientY: cy,
            button: 0,
            buttons: 1
          };
          if (typeof PointerEvent === 'function') {
            el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
          }
          el.dispatchEvent(new MouseEvent('mousedown', common));
          if (typeof PointerEvent === 'function') {
            el.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
          }
          el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
        } catch {}
      }

      function dispatchHover(el) {
        try {
          const r = el.getBoundingClientRect();
          const cx = Math.round(r.left + r.width / 2);
          const cy = Math.round(r.top + r.height / 2);
          const common = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
          if (typeof PointerEvent === 'function') {
            el.dispatchEvent(new PointerEvent('pointerenter', { ...common, bubbles: false, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
            el.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
            el.dispatchEvent(new PointerEvent('pointermove', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
          }
          el.dispatchEvent(new MouseEvent('mouseenter', { ...common, bubbles: false }));
          el.dispatchEvent(new MouseEvent('mouseover', common));
          el.dispatchEvent(new MouseEvent('mousemove', common));
        } catch {}
      }

      function dismissOpenMenu(btn, openedViaPointer) {
        try {
          const escOpts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
          const target = document.activeElement || document.body;
          if (target) target.dispatchEvent(new KeyboardEvent('keydown', escOpts));
          document.dispatchEvent(new KeyboardEvent('keydown', escOpts));
        } catch {}
        try {
          if (btn && btn.isConnected && btn.getAttribute('aria-expanded') === 'true') {
            if (openedViaPointer) dispatchPointerClick(btn);
            else btn.click();
          }
        } catch {}
      }

      function findPluginsSubmenuObserverItem() {
        try {
          const bySidecarId = document.querySelectorAll(
            '[data-testid="plugins-submenu-item"][data-sidecar-id*="gemini-neko-cockpit" i], ' +
            '[data-testid="plugins-submenu-item"][data-sidecar-id*="neko-cockpit" i]'
          );
          for (const el of bySidecarId) {
            if (!isInsideOwnHud(el) && isElementVisible(el)) return el;
          }
          const allItems = document.querySelectorAll('[data-testid="plugins-submenu-item"]');
          for (const el of allItems) {
            if (isInsideOwnHud(el) || !isElementVisible(el)) continue;
            const txt = (el.textContent || '').trim();
            if (/上下文与额度观察|Gemini\s*猫娘观察台/.test(txt)) return el;
          }
        } catch {}
        return null;
      }

      async function clickObserverSubmenuItem(item, parentTrigger, openedViaPointer) {
        if (hudDisposed || !item || !item.isConnected) return false;
        try { item.click(); } catch {}
        await waitMs(220);
        if (hudDisposed) {
          dismissOpenMenu(parentTrigger, openedViaPointer);
          return false;
        }
        if (findVisibleObserverIframe()) return true;
        if (item.isConnected && isElementVisible(item)) {
          dispatchPointerClick(item);
          try { item.click(); } catch {}
          await waitMs(220);
          if (hudDisposed) {
            dismissOpenMenu(parentTrigger, openedViaPointer);
            return false;
          }
          if (findVisibleObserverIframe()) return true;
        }
        dismissOpenMenu(parentTrigger, openedViaPointer);
        await waitMs(40);
        if (hudDisposed) return false;
        return Boolean(findVisibleObserverIframe());
      }

      async function tryOpenViaExactPluginsMenus(seq) {
        if (hudDisposed) return false;
        const alreadyVisibleItem = findPluginsSubmenuObserverItem();
        if (alreadyVisibleItem) {
          return clickObserverSubmenuItem(alreadyVisibleItem, null, false);
        }

        const moreBtns = Array.from(document.querySelectorAll('[data-testid="titlebar-more-actions"]'))
          .filter((el) => !isInsideOwnHud(el) && isElementVisible(el));
        for (const moreBtn of moreBtns) {
          if (hudDisposed || seq !== sidecarToggleSeq) return false;
          let openedViaPointer = false;
          try { moreBtn.click(); } catch {}
          await waitMs(70);
          if (hudDisposed || seq !== sidecarToggleSeq) {
            dismissOpenMenu(moreBtn, false);
            return false;
          }
          let subTrigger = document.querySelector('[data-testid="plugins-submenu-trigger"]');
          if (!subTrigger || !isElementVisible(subTrigger)) {
            if (moreBtn.getAttribute('aria-expanded') !== 'true') {
              openedViaPointer = true;
              dispatchPointerClick(moreBtn);
              await waitMs(85);
              if (hudDisposed || seq !== sidecarToggleSeq) {
                dismissOpenMenu(moreBtn, true);
                return false;
              }
              subTrigger = document.querySelector('[data-testid="plugins-submenu-trigger"]');
            }
          }
          if (subTrigger && isElementVisible(subTrigger)) {
            dispatchHover(subTrigger);
            await waitMs(90);
            if (hudDisposed || seq !== sidecarToggleSeq) {
              dismissOpenMenu(moreBtn, openedViaPointer);
              return false;
            }
            let item = findPluginsSubmenuObserverItem();
            if (!item) {
              try { subTrigger.click(); } catch {}
              await waitMs(90);
              if (hudDisposed || seq !== sidecarToggleSeq) {
                dismissOpenMenu(moreBtn, openedViaPointer);
                return false;
              }
              item = findPluginsSubmenuObserverItem();
            }
            if (!item) {
              dispatchPointerClick(subTrigger);
              await waitMs(90);
              if (hudDisposed || seq !== sidecarToggleSeq) {
                dismissOpenMenu(moreBtn, openedViaPointer);
                return false;
              }
              item = findPluginsSubmenuObserverItem();
            }
            if (item) {
              const ok = await clickObserverSubmenuItem(item, moreBtn, openedViaPointer);
              if (hudDisposed) return false;
              if (ok) return true;
              continue;
            }
          }
          dismissOpenMenu(moreBtn, openedViaPointer);
          await waitMs(45);
        }

        const directTriggers = Array.from(
          document.querySelectorAll('[data-testid="new-tab-card-extensions"], [data-testid="overview-panel-row-plugins"]')
        ).filter((el) => !isInsideOwnHud(el) && isElementVisible(el));
        for (const trig of directTriggers) {
          if (hudDisposed || seq !== sidecarToggleSeq) return false;
          const isOverviewRow = trig.getAttribute('data-testid') === 'overview-panel-row-plugins';
          let openedViaPointer = false;
          if (isOverviewRow) {
            dispatchHover(trig);
            await waitMs(95);
          } else {
            try { trig.click(); } catch {}
            await waitMs(75);
          }
          if (hudDisposed || seq !== sidecarToggleSeq) {
            dismissOpenMenu(trig, false);
            return false;
          }
          let item = findPluginsSubmenuObserverItem();
          if (!item) {
            openedViaPointer = true;
            dispatchPointerClick(trig);
            try { trig.click(); } catch {}
            await waitMs(90);
            if (hudDisposed || seq !== sidecarToggleSeq) {
              dismissOpenMenu(trig, true);
              return false;
            }
            item = findPluginsSubmenuObserverItem();
          }
          if (item) {
            const ok = await clickObserverSubmenuItem(item, trig, openedViaPointer);
            if (hudDisposed) return false;
            if (ok) return true;
            continue;
          }
          dismissOpenMenu(trig, openedViaPointer);
          await waitMs(45);
        }

        return false;
      }

      async function openSidecarObserverPanel() {
        if (hudDisposed) return;
        const seq = ++sidecarToggleSeq;
        if (hud.panelMode) {
          hud.panelMode = '';
          syncPanelVisibility();
        }

        const visibleFr = findVisibleObserverIframe();
        if (visibleFr) {
          const pinnedBtn = findPinnedTitlebarShortcut();
          if (pinnedBtn && pinnedBtn.getAttribute('aria-pressed') === 'true') {
            try { pinnedBtn.click(); } catch {}
            await waitMs(120);
            if (hudDisposed || seq !== sidecarToggleSeq || !findVisibleObserverIframe()) return;
          }
          const closeBtn = findObserverTabCloseButton();
          if (closeBtn) {
            try { closeBtn.click(); } catch {}
            return;
          }
          return;
        }

        if (hud.modalOpen) {
          try { closeObserverModal(); } catch {}
          return;
        }

        const pinnedBtn = findPinnedTitlebarShortcut();
        if (pinnedBtn) {
          try { pinnedBtn.click(); } catch {}
          await waitMs(160);
          if (hudDisposed || seq !== sidecarToggleSeq || findVisibleObserverIframe()) return;
        }

        const tabEl = findObserverTabControl();
        if (tabEl) {
          try { tabEl.click(); } catch {}
          await waitMs(160);
          if (hudDisposed || seq !== sidecarToggleSeq || findVisibleObserverIframe()) return;
        }

        const pillEl = findRenderedSidecarChatPill();
        if (pillEl) {
          try { pillEl.click(); } catch {}
          await waitMs(180);
          if (hudDisposed || seq !== sidecarToggleSeq || findVisibleObserverIframe()) return;
        }

        const openedFromMenu = await tryOpenViaExactPluginsMenus(seq);
        if (hudDisposed || seq !== sidecarToggleSeq || openedFromMenu || findVisibleObserverIframe()) return;

        if (hudDisposed) return;
        try { openObserverModal(); } catch {}
      }

      const isMiddleShortcutEnabled = () => {
        const mode = hud.prefs.openSidecarShortcut || 'off';
        return mode === 'middle-click' || mode === 'both';
      };

      avatarBtn.addEventListener('mousedown', (e) => {
        if (e.button === 1 && isMiddleShortcutEnabled()) {
          e.preventDefault();
          e.stopPropagation();
        }
      });

      avatarBtn.addEventListener('auxclick', (e) => {
        if (e.button === 1 && isMiddleShortcutEnabled()) {
          e.preventDefault();
          e.stopPropagation();
          openSidecarObserverPanel();
        }
      });

      avatarBtn.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button === 1) {
          if (isMiddleShortcutEnabled()) {
            e.preventDefault();
            e.stopPropagation();
          }
          return;
        }
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const r = root.getBoundingClientRect();
        drag = {
          id: e.pointerId,
          sx: e.clientX,
          sy: e.clientY,
          ox: r.left,
          oy: r.top,
          moved: false,
          t: Date.now()
        };
        avatarBtn.classList.add('is-pressed');
        try { avatarBtn.setPointerCapture(e.pointerId); } catch {}
        playPressSound();
      });

      avatarBtn.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.sx;
        const dy = e.clientY - drag.sy;
        if (!drag.moved && dx * dx + dy * dy >= 81) {
          drag.moved = true;
          avatarBtn.classList.remove('is-pressed');
          root.classList.add('is-dragging');
          hud.isDraggingPet = true;
          syncNativeOverlayState();
        }
        if (!drag.moved) return;
        setPetLeftTop(drag.ox + dx, drag.oy + dy, { allowOverSidePane: true });
      });

      function finishDragOrPoke(e, canceled) {
        if (!drag || e.pointerId !== drag.id) return;
        const curDrag = drag;
        drag = null;
        avatarBtn.classList.remove('is-pressed');
        root.classList.remove('is-dragging');
        const wasDragging = Boolean(hud.isDraggingPet);
        hud.isDraggingPet = false;
        if (wasDragging) syncNativeOverlayState();
        try { avatarBtn.releasePointerCapture(e.pointerId); } catch {}
        if (canceled) {
          if (wasDragging) applyPetPositionFromAnchor();
          return;
        }

        if (!curDrag.moved && Date.now() - curDrag.t < 750) {
          handleCharacterLeftClick(e);
          return;
        }

        // Quarter-region edge snap flush to viewport border (or chat-pane edge when side pane is open)
        const vw = Math.max(200, window.innerWidth || 1280);
        const vh = Math.max(200, window.innerHeight || 800);
        const sz = hud.prefs.size || 112;
        const r = root.getBoundingClientRect();
        const cx = r.left + sz / 2;
        const cy = r.top + sz / 2;

        const sideInfo = detectRightSidePane(vw, vh);
        const effVw = sideInfo.active ? Math.max(200, sideInfo.left) : vw;
        const rightInset = getRightEdgeInset(vw, vh, sz, sideInfo);
        const snapRight = cx > effVw * 0.72;
        const snapLeft = cx < effVw * 0.25;
        let targetL = r.left;
        let targetT = r.top;
        if (snapLeft) targetL = 0;
        else if (snapRight) targetL = Math.max(0, vw - sz - rightInset);

        if (cy < vh * 0.25) targetT = 36;
        else if (cy > vh * 0.75) targetT = vh - sz;

        const finalPos = setPetLeftTop(targetL, targetT) || { left: targetL, top: targetT };
        const newAnchor = computeAnchorFromRect(finalPos.left, finalPos.top, sz);
        if (snapRight) {
          newAnchor.hAnchor = 'right';
          newAnchor.hDist = 0;
        }
        savePrefsPatch({ anchor: newAnchor });
      }

      avatarBtn.addEventListener('pointerup', (e) => finishDragOrPoke(e, false));
      avatarBtn.addEventListener('pointercancel', (e) => finishDragOrPoke(e, true));

      function addCustomDialogueFromInput() {
        const inp = root.querySelector('#gn-custom-dialogue-input');
        if (!inp) return;
        const text = String(inp.value || '').trim().slice(0, 120);
        if (!text) return;
        const prev = Array.isArray(hud.prefs.customDialogues) ? hud.prefs.customDialogues : [];
        if (prev.includes(text)) {
          inp.value = '';
          return;
        }
        const next = [text, ...prev].slice(0, 60);
        savePrefsPatch({ customDialogues: next }).then(() => {
          renderSettingsPanel();
        });
      }

      // Click handlers inside right-click card & settings panel
      root.addEventListener('click', (e) => {
        const actEl = e.target && e.target.closest ? e.target.closest('[data-gn-pet]') : null;
        if (actEl) {
          e.stopPropagation();
          const act = actEl.getAttribute('data-gn-pet');
          if (act === 'close-panel') {
            hud.panelMode = '';
            syncPanelVisibility();
          } else if (act === 'open-settings') {
            hud.panelMode = 'settings';
            syncPanelVisibility();
          } else if (act === 'back-card') {
            hud.panelMode = 'card';
            syncPanelVisibility();
          } else if (act === 'open-observer') {
            hud.panelMode = '';
            syncPanelVisibility();
            openObserverModal();
          } else if (act === 'toggle-pin-toolbar') {
            savePrefsPatch({ pinObserverToolbar: !hud.prefs.pinObserverToolbar });
            renderSettingsPanel();
          } else if (act === 'toggle-middle-sidecar') {
            const curOn = hud.prefs.openSidecarShortcut === 'middle-click' || hud.prefs.openSidecarShortcut === 'both';
            savePrefsPatch({ openSidecarShortcut: curOn ? 'off' : 'middle-click' });
            renderSettingsPanel();
          } else if (act === 'toggle-cdp-mode') {
            const nextCdp = hud.prefs.cdpInjectionEnabled === false;
            savePrefsPatch({ cdpInjectionEnabled: nextCdp });
            renderSettingsPanel();
          } else if (act === 'open-daily-tokens') {
            hud.panelMode = 'daily';
            hud.dailySelectedDate = '';
            syncPanelVisibility();
            loadDailyHeatmapData(true);
          } else if (act === 'open-daily-modal') {
            hud.panelMode = '';
            syncPanelVisibility();
            openDailyTokensModal();
          } else if (act === 'refresh-daily') {
            loadDailyHeatmapData(true);
          } else if (act === 'refresh') {
            refreshTelemetry(true);
          } else if (act === 'add-dialogue') {
            addCustomDialogueFromInput();
          } else if (act === 'reset-frames') {
            invokeHud('neko-hud:reset-frames', '').then((res) => {
              if (res && res.ok) {
                if (res.prefs) hud.prefs = { ...hud.prefs, ...res.prefs };
                if (res.defaultFrames) hud.defaultFrames = res.defaultFrames;
                if (res.builtinSkins) hud.builtinSkins = res.builtinSkins;
                if (res.frames) hud.frames = res.frames;
                updatePetFrameSrcs();
                renderSettingsPanel();
              }
            }).catch(() => {});
          } else if (act === 'toggle-sound') {
            const next = !hud.prefs.soundEnabled;
            savePrefsPatch({ soundEnabled: next });
            if (next) warmActiveSounds();
            else suspendAudioNow();
            renderSettingsPanel();
          } else if (act === 'test-sound') {
            if (!hud.prefs.soundEnabled) savePrefsPatch({ soundEnabled: true });
            warmActiveSounds();
            if ((hud.prefs.soundSet || 'boing') === 'custom') {
              const hasPress = Boolean(getCustomSoundAsset('press'));
              const hasRelease = Boolean(getCustomSoundAsset('release'));
              if (hasPress && hasRelease) {
                playPressSound();
                playPokeReleaseSound(false);
              } else if (hasPress) {
                playPressSound();
              } else {
                playPokeReleaseSound(false);
              }
            } else {
              playPokeReleaseSound(false);
            }
          } else if (act === 'reset-audio-all') {
            invokeHud('neko-hud:reset-audio', '').then((res) => {
              if (res && res.ok) {
                if (res.prefs) hud.prefs = { ...hud.prefs, ...res.prefs };
                if (res.customSounds) hud.customSounds = res.customSounds;
                hud.customAudio = res.customAudio || null;
                for (const k of ['custom', 'custom_press', 'custom_release', 'custom_complete', 'custom_review']) {
                  delete decodedAudio[k];
                  delete decodingAudio[k];
                }
                renderSettingsPanel();
              }
            }).catch(() => {});
          } else if (act === 'toggle-avoid-side-pane') {
            const nextAvoid = hud.prefs.avoidSidePane === false;
            if (!nextAvoid) {
              hud.nativeSidePane = { active: false, left: 0, rightInset: 0, top: 0, bottom: 0, ts: 0 };
              hud.lastSidePaneInset = 0;
            }
            savePrefsPatch({ avoidSidePane: nextAvoid });
            renderSettingsPanel();
            if (nextAvoid && typeof hud.refreshNativeSidePane === 'function') {
              hud.refreshNativeSidePane(true);
            }
          } else if (act === 'toggle-avoid-scrollbar') {
            savePrefsPatch({ avoidScrollbar: !hud.prefs.avoidScrollbar });
            renderSettingsPanel();
          } else if (act === 'toggle-statsbar') {
            savePrefsPatch({ showStatsBar: hud.prefs.showStatsBar === false });
            mountStatsBarOnly();
            updateStatsBar();
            renderSettingsPanel();
          } else if (act === 'toggle-review-alert') {
            savePrefsPatch({ reviewAlertEnabled: hud.prefs.reviewAlertEnabled === false });
            syncReviewAlertState();
            updatePetPoseDom();
            renderSettingsPanel();
          } else if (act === 'toggle-review-sound') {
            const next = hud.prefs.reviewAlertSound === false;
            savePrefsPatch({ reviewAlertSound: next });
            if (next) {
              warmActiveSounds();
              playReviewAlertSound();
            }
            renderSettingsPanel();
          } else if (act === 'toggle-turn-bubble') {
            savePrefsPatch({ turnCostBubble: hud.prefs.turnCostBubble === false });
            renderSettingsPanel();
          } else if (act === 'toggle-easter') {
            savePrefsPatch({ completionEasterEgg: hud.prefs.completionEasterEgg === false });
            renderSettingsPanel();
          } else if (act === 'toggle-done-sound') {
            savePrefsPatch({ completionSound: !hud.prefs.completionSound });
            renderSettingsPanel();
          }
          return;
        }

        const ghCellEl = e.target && e.target.closest ? e.target.closest('[data-gn-gh-date]') : null;
        if (ghCellEl) {
          e.stopPropagation();
          const dk = ghCellEl.getAttribute('data-gn-gh-date');
          if (dk) updateDailyHeatmapSelection(dk);
          return;
        }

        const bubbleSizeEl = e.target && e.target.closest ? e.target.closest('[data-gn-bubble-size]') : null;
        if (bubbleSizeEl) {
          e.stopPropagation();
          const nextScale = Math.max(0.65, Math.min(1.6, Math.round(Number(bubbleSizeEl.getAttribute('data-gn-bubble-size')) * 100) / 100));
          savePrefsPatch({ bubbleScale: nextScale });
          renderSettingsPanel();
          return;
        }

        const bubbleStepEl = e.target && e.target.closest ? e.target.closest('[data-gn-bubble-step]') : null;
        if (bubbleStepEl) {
          e.stopPropagation();
          const cur = Math.max(0.65, Math.min(1.6, Number(hud.prefs.bubbleScale) || 1));
          const delta = Number(bubbleStepEl.getAttribute('data-gn-bubble-step')) || 0;
          const nextScale = Math.max(0.65, Math.min(1.6, Math.round((cur + delta) * 100) / 100));
          savePrefsPatch({ bubbleScale: nextScale });
          renderSettingsPanel();
          return;
        }

        const bubbleFontEl = e.target && e.target.closest ? e.target.closest('[data-gn-bubble-font]') : null;
        if (bubbleFontEl) {
          e.stopPropagation();
          const nextScale = Math.max(0.75, Math.min(1.6, Math.round(Number(bubbleFontEl.getAttribute('data-gn-bubble-font')) * 100) / 100));
          savePrefsPatch({ bubbleFontScale: nextScale });
          renderSettingsPanel();
          return;
        }

        const bubbleFontStepEl = e.target && e.target.closest ? e.target.closest('[data-gn-bubble-font-step]') : null;
        if (bubbleFontStepEl) {
          e.stopPropagation();
          const cur = Math.max(0.75, Math.min(1.6, Number(hud.prefs.bubbleFontScale) || 1));
          const delta = Number(bubbleFontStepEl.getAttribute('data-gn-bubble-font-step')) || 0;
          const nextScale = Math.max(0.75, Math.min(1.6, Math.round((cur + delta) * 100) / 100));
          savePrefsPatch({ bubbleFontScale: nextScale });
          renderSettingsPanel();
          return;
        }

        const autoHideOffEl = e.target && e.target.closest ? e.target.closest('[data-gn-autohide-off]') : null;
        if (autoHideOffEl) {
          e.stopPropagation();
          const key = autoHideOffEl.getAttribute('data-gn-autohide-off') === 'turnCostAutoHideSec' ? 'turnCostAutoHideSec' : 'bubbleAutoHideSec';
          savePrefsPatch({ [key]: 0 });
          if (key === 'bubbleAutoHideSec' && (hud.bubbleStage === 1 || hud.bubbleStage === 2)) {
            clearPokeBubbleTimer();
          } else if (key === 'turnCostAutoHideSec' && hud.bubbleStage === 3) {
            clearTurnBubbleTimer();
            renderThoughtBubbleContent(false);
          }
          renderSettingsPanel();
          return;
        }

        const bubbleStyleEl = e.target && e.target.closest ? e.target.closest('[data-gn-bubble-style]') : null;
        if (bubbleStyleEl) {
          e.stopPropagation();
          const st = bubbleStyleEl.getAttribute('data-gn-bubble-style') === 'bars' ? 'bars' : 'text';
          savePrefsPatch({ bubbleStyle: st });
          if (hud.bubbleStage === 1) renderThoughtBubbleContent(false);
          renderSettingsPanel();
          return;
        }

        const pickFrameEl = e.target && e.target.closest ? e.target.closest('[data-gn-pick-frame]') : null;
        if (pickFrameEl) {
          e.stopPropagation();
          const fKey = pickFrameEl.getAttribute('data-gn-pick-frame');
          invokeHud('neko-hud:pick-frame', fKey).then((res) => {
            if (res && res.ok) {
              if (res.prefs) hud.prefs = { ...hud.prefs, ...res.prefs };
              if (res.frameKey && res.dataUrl) {
                hud.frames[res.frameKey] = res.dataUrl;
                updatePetFrameSrcs();
              }
              renderSettingsPanel();
            } else if (res && !res.canceled) {
              showSettingsNotice(res.error || '打开图片选择器失败');
            }
          }).catch((err) => {
            showSettingsNotice((err && err.message) || '打开图片选择器失败');
          });
          return;
        }

        const delDlgEl = e.target && e.target.closest ? e.target.closest('[data-gn-del-dialogue]') : null;
        if (delDlgEl) {
          e.stopPropagation();
          const idx = Number(delDlgEl.getAttribute('data-gn-del-dialogue'));
          const prev = Array.isArray(hud.prefs.customDialogues) ? hud.prefs.customDialogues : [];
          if (Number.isInteger(idx) && idx >= 0 && idx < prev.length) {
            const next = prev.filter((_, i) => i !== idx);
            savePrefsPatch({ customDialogues: next }).then(() => {
              renderSettingsPanel();
            });
          }
          return;
        }

        const skinEl = e.target && e.target.closest ? e.target.closest('[data-gn-skin]') : null;
        if (skinEl) {
          e.stopPropagation();
          const nextSkin = skinEl.getAttribute('data-gn-skin') === 'heterochromia' ? 'heterochromia' : 'purple';
          hud.prefs.skin = nextSkin;
          applyBuiltinSkinFrames(nextSkin);
          savePrefsPatch({ skin: nextSkin });
          renderSettingsPanel();
          return;
        }

        const pickAudioEl = e.target && e.target.closest ? e.target.closest('[data-gn-pick-audio]') : null;
        if (pickAudioEl) {
          e.stopPropagation();
          const slot = pickAudioEl.getAttribute('data-gn-pick-audio') || 'release';
          invokeHud('neko-hud:pick-audio', slot).then((res) => {
            if (res && res.ok) {
              if (res.prefs) hud.prefs = { ...hud.prefs, ...res.prefs };
              if (res.customSounds) hud.customSounds = res.customSounds;
              hud.customAudio = res.customAudio || null;
              delete decodedAudio[`custom_${slot}`];
              delete decodingAudio[`custom_${slot}`];
              if (slot === 'release') {
                delete decodedAudio.custom;
                delete decodingAudio.custom;
              }
              warmActiveSounds();
              previewSoundSlot(slot);
              renderSettingsPanel();
            } else if (res && !res.canceled) {
              showSettingsNotice(res.error || '打开音频选择器失败');
            }
          }).catch((err) => {
            showSettingsNotice((err && err.message) || '打开音频选择器失败');
          });
          return;
        }

        const testAudioEl = e.target && e.target.closest ? e.target.closest('[data-gn-test-audio]') : null;
        if (testAudioEl) {
          e.stopPropagation();
          const slot = testAudioEl.getAttribute('data-gn-test-audio') || 'release';
          previewSoundSlot(slot);
          return;
        }

        const resetAudioEl = e.target && e.target.closest ? e.target.closest('[data-gn-reset-audio]') : null;
        if (resetAudioEl) {
          e.stopPropagation();
          const slot = resetAudioEl.getAttribute('data-gn-reset-audio') || 'release';
          invokeHud('neko-hud:reset-audio', slot).then((res) => {
            if (res && res.ok) {
              if (res.prefs) hud.prefs = { ...hud.prefs, ...res.prefs };
              if (res.customSounds) hud.customSounds = res.customSounds;
              hud.customAudio = res.customAudio || null;
              delete decodedAudio[`custom_${slot}`];
              delete decodingAudio[`custom_${slot}`];
              if (slot === 'release') {
                delete decodedAudio.custom;
                delete decodingAudio.custom;
              }
              renderSettingsPanel();
            }
          }).catch(() => {});
          return;
        }

        const forgetAccEl = e.target && e.target.closest ? e.target.closest('[data-gn-forget-account]') : null;
        if (forgetAccEl) {
          e.stopPropagation();
          const email = forgetAccEl.getAttribute('data-gn-forget-account') || '';
          invokeHud('neko-hud:forget-account', email).then((res) => {
            if (res && res.ok && hud.state) {
              hud.state.accountQuotas = Array.isArray(res.accountQuotas) ? res.accountQuotas : [];
              renderCardPanel();
            }
          }).catch(() => {});
          return;
        }

        const setEl = e.target && e.target.closest ? e.target.closest('[data-gn-soundset]') : null;
        if (setEl) {
          e.stopPropagation();
          const set = setEl.getAttribute('data-gn-soundset');
          savePrefsPatch({ soundSet: set, soundEnabled: true });
          warmActiveSounds();
          playPokeReleaseSound(false);
          renderSettingsPanel();
          return;
        }

        const cornerEl = e.target && e.target.closest ? e.target.closest('[data-gn-corner]') : null;
        if (cornerEl) {
          e.stopPropagation();
          const key = cornerEl.getAttribute('data-gn-corner');
          const [vAnchor, hAnchor] = key.split('-');
          const anchor = {
            v: 2,
            hAnchor: hAnchor === 'left' ? 'left' : 'right',
            hDist: 0,
            vAnchor: vAnchor === 'top' ? 'top' : 'bottom',
            vDist: vAnchor === 'top' ? 36 : 0
          };
          savePrefsPatch({ anchor });
          renderSettingsPanel();
        }
      });

      root.addEventListener('mouseover', (e) => {
        if (hud.panelMode !== 'daily') return;
        const ghCellEl = e.target && e.target.closest ? e.target.closest('[data-gn-gh-date]') : null;
        if (ghCellEl) {
          const dk = ghCellEl.getAttribute('data-gn-gh-date');
          if (dk && dk !== hud.dailySelectedDate) {
            updateDailyHeatmapSelection(dk);
          }
        }
      });

      // Handle Enter inside custom dialogue input
      root.addEventListener('keydown', (e) => {
        if (e.target && e.target.id === 'gn-custom-dialogue-input') {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            addCustomDialogueFromInput();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            hud.panelMode = '';
            syncPanelVisibility();
          }
        }
      });

      // Live slider input without CSS transition jitter
      root.addEventListener('input', (e) => {
        const range = e.target && e.target.closest ? e.target.closest('[data-gn-range]') : null;
        if (!range) return;
        const kind = range.getAttribute('data-gn-range');
        const val = Number(range.value);
        if (kind === 'size') {
          root.classList.add('is-resizing');
          hud.prefs.size = val;
          const lbl = root.querySelector('[data-gn-val="size"]');
          if (lbl) lbl.textContent = `${val}px`;
          applyPetPositionFromAnchor();
        } else if (kind === 'opacity') {
          hud.prefs.opacity = Math.round(val) / 100;
          const lbl = root.querySelector('[data-gn-val="opacity"]');
          if (lbl) lbl.textContent = `${val}%`;
          applyPetPositionFromAnchor();
        } else if (kind === 'volume') {
          hud.prefs.volume = Math.round(val) / 100;
          const lbl = root.querySelector('[data-gn-val="volume"]');
          if (lbl) lbl.textContent = `${val}%`;
        } else if (kind === 'scrollbarMargin') {
          root.classList.add('is-resizing');
          hud.prefs.scrollbarMargin = val;
          const lbl = root.querySelector('[data-gn-val="scrollbarMargin"]');
          if (lbl) lbl.textContent = `${val}px`;
          applyPetPositionFromAnchor();
        }
      });

      root.addEventListener('change', (e) => {
        const autoHideInput = e.target && e.target.closest ? e.target.closest('[data-gn-autohide-input]') : null;
        if (autoHideInput) {
          const key = autoHideInput.getAttribute('data-gn-autohide-input') === 'turnCostAutoHideSec' ? 'turnCostAutoHideSec' : 'bubbleAutoHideSec';
          const raw = Number(autoHideInput.value);
          const nextSec = Number.isFinite(raw) ? (raw <= 0 ? 0 : Math.min(60, Math.round(raw))) : (key === 'turnCostAutoHideSec' ? 10 : 8);
          savePrefsPatch({ [key]: nextSec });
          if (key === 'bubbleAutoHideSec' && (hud.bubbleStage === 1 || hud.bubbleStage === 2)) {
            if (nextSec <= 0) clearPokeBubbleTimer();
            else schedulePokeBubbleAutoHide();
          } else if (key === 'turnCostAutoHideSec' && hud.bubbleStage === 3) {
            if (nextSec <= 0) clearTurnBubbleTimer();
            else scheduleTurnBubbleAutoHide();
            renderThoughtBubbleContent(false);
          }
          renderSettingsPanel();
          return;
        }
        const range = e.target && e.target.closest ? e.target.closest('[data-gn-range]') : null;
        if (!range) return;
        root.classList.remove('is-resizing');
        const kind = range.getAttribute('data-gn-range');
        const val = Number(range.value);
        if (kind === 'size') {
          savePrefsPatch({ size: val });
        } else if (kind === 'opacity') {
          savePrefsPatch({ opacity: Math.round(val) / 100 });
        } else if (kind === 'volume') {
          savePrefsPatch({ volume: Math.round(val) / 100 });
        } else if (kind === 'scrollbarMargin') {
          savePrefsPatch({ scrollbarMargin: val });
        }
      });

      updatePetWidget();
    }

    // ---- Component B: In-Window Context Observer Modal ----
    function ensureObserverModal() {
      if (hudDisposed) return null;
      let modal = document.getElementById(IDS.modal);
      if (modal || !document.body) return modal;
      modal = document.createElement('div');
      modal.id = IDS.modal;
      modal.innerHTML = `
        <div class="gn-modal-card">
          <div class="gn-modal-head">
            <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1;">
              <span class="gn-ico-label" style="font-size:13.5px;font-weight:600;white-space:nowrap;">${ICONS.sparkle}<span>反重力上下文观察窗口</span></span>
              <select id="gn-conv-select" class="gn-select"></select>
            </div>
            <button type="button" class="gn-icon-btn" data-gn-close-modal="1" title="关闭 (Esc)">${ICONS.close}</button>
          </div>
          <div class="gn-modal-body" id="gn-modal-body"></div>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        const statsFsEl = e.target && e.target.closest ? e.target.closest('[data-gn-stats-fs]') : null;
        if (statsFsEl) {
          e.stopPropagation();
          const raw = Number(statsFsEl.getAttribute('data-gn-stats-fs'));
          const nextFs = Number.isFinite(raw) ? Math.max(9, Math.min(16, Math.round(raw * 2) / 2)) : 10.5;
          savePrefsPatch({ statsBarFontSize: nextFs });
          renderObserverModal();
          return;
        }
        const statsFsStepEl = e.target && e.target.closest ? e.target.closest('[data-gn-stats-fs-step]') : null;
        if (statsFsStepEl) {
          e.stopPropagation();
          const cur = Math.max(9, Math.min(16, Math.round((Number(hud.prefs.statsBarFontSize) || 10.5) * 2) / 2));
          const delta = Number(statsFsStepEl.getAttribute('data-gn-stats-fs-step')) || 0;
          const nextFs = Math.max(9, Math.min(16, Math.round((cur + delta) * 2) / 2));
          savePrefsPatch({ statsBarFontSize: nextFs });
          renderObserverModal();
          return;
        }
        const forgetModalAccEl = e.target && e.target.closest ? e.target.closest('[data-gn-forget-account]') : null;
        if (forgetModalAccEl) {
          e.stopPropagation();
          const email = forgetModalAccEl.getAttribute('data-gn-forget-account') || '';
          invokeHud('neko-hud:forget-account', email).then((res) => {
            if (res && res.ok && hud.state) {
              hud.state.accountQuotas = Array.isArray(res.accountQuotas) ? res.accountQuotas : [];
              renderObserverModal();
            }
          }).catch(() => {});
          return;
        }
        if (e.target === modal || e.target.closest('[data-gn-close-modal]')) {
          closeObserverModal();
        }
      });
      modal.addEventListener('change', (e) => {
        const sel = e.target.closest('#gn-conv-select');
        if (sel) {
          hud.modalConvId = sel.value || '';
          if (hud.modalConvId) {
            loadObserverBreakdown(hud.modalConvId);
          } else {
            hud.modalBreakdown = null;
            renderObserverModal();
          }
        }
      });
      document.body.appendChild(modal);
      return modal;
    }

    async function loadObserverBreakdown(convId) {
      if (hudDisposed) return;
      if (!convId) {
        hud.modalBreakdown = null;
        renderObserverModal();
        return;
      }
      hud.modalBreakdown = null;
      renderObserverModal();
      try {
        const bd = await invokeHud('neko-hud:get-breakdown', convId);
        if (hudDisposed) return;
        if (hud.modalConvId === convId) {
          hud.modalBreakdown = bd;
        }
      } catch {}
      if (hudDisposed) return;
      renderObserverModal();
    }

    async function openObserverModal() {
      if (hudDisposed) return;
      if (hud.dailyModalOpen) closeDailyTokensModal();
      const modal = ensureObserverModal();
      if (!modal) return;
      syncActiveConversation();
      hud.modalOpen = true;
      modal.classList.add('is-open');
      syncNativeOverlayState();
      const activeId = detectActiveConvId();
      hud.modalConvId = activeId;
      hud.modalBreakdown = null;
      renderObserverModal();
      try {
        const [list] = await Promise.all([
          invokeHud('neko-hud:list-conversations').catch(() => []),
          refreshTelemetry(true)
        ]);
        if (hudDisposed) return;
        hud.modalConvList = Array.isArray(list) ? list : [];
      } catch {}
      if (hudDisposed) return;
      const latestId = detectActiveConvId();
      if (!hud.modalConvId || hud.modalConvId === latestId) {
        hud.modalConvId = latestId;
      }
      if (hud.modalConvId) {
        await loadObserverBreakdown(hud.modalConvId);
      } else {
        renderObserverModal();
      }
    }

    function closeObserverModal() {
      hud.modalOpen = false;
      const modal = document.getElementById(IDS.modal);
      if (modal) modal.classList.remove('is-open');
      syncNativeOverlayState();
    }

    function renderObserverModal() {
      const modal = document.getElementById(IDS.modal);
      if (!modal || !hud.modalOpen) return;
      const stateConv = hud.state && hud.state.conv;
      const modalConv = (stateConv && hud.modalConvId && String(stateConv.id || '').toLowerCase() === String(hud.modalConvId).toLowerCase())
        ? stateConv
        : null;
      const bd = (hud.modalBreakdown && (!hud.modalConvId || !hud.modalBreakdown.id || String(hud.modalBreakdown.id).toLowerCase() === String(hud.modalConvId).toLowerCase()))
        ? hud.modalBreakdown
        : null;
      const quota = hud.state && hud.state.quota;
      const groups = (quota && Array.isArray(quota.groups)) ? quota.groups : [];

      const curTok = (bd && bd.currentTokens) || (modalConv && modalConv.contextTokens) || 0;
      const maxTok = (bd && bd.observedCeiling) || (modalConv && modalConv.contextMaxTokens) || 0;
      const pct = maxTok > 0 ? Math.min(100, Math.round((curTok / maxTok) * 1000) / 10) : 0;
      const srvGroups = (bd && bd.serverTokenBreakdown && bd.serverTokenBreakdown.groups) || (modalConv && modalConv.tokenBreakdown && modalConv.tokenBreakdown.groups) || [];
      const cats = (bd && Array.isArray(bd.categories)) ? bd.categories : [];
      const skills = (bd && Array.isArray(bd.activeSkills)) ? bd.activeSkills : [];
      const heavy = (bd && Array.isArray(bd.heaviestSteps)) ? bd.heaviestSteps : [];
      const topFiles = (bd && Array.isArray(bd.topFiles)) ? bd.topFiles : [];
      const hasExactMatch = Boolean(hud.modalConvId && hud.modalConvList.some((c) => c.id === hud.modalConvId));
      const convOptsList = [];
      if (!hud.modalConvId) {
        convOptsList.push(`<option value="" selected>当前新对话 (暂无会话记录)</option>`);
      } else if (!hasExactMatch) {
        convOptsList.push(`<option value="${esc(hud.modalConvId)}" selected>${esc((modalConv && modalConv.title) || '当前对话 (' + hud.modalConvId.slice(0, 8) + ')')}</option>`);
      }
      for (const c of hud.modalConvList) {
        convOptsList.push(`<option value="${esc(c.id)}" ${c.id === hud.modalConvId ? 'selected' : ''}>${esc(c.title)} (${c.rounds}轮 ${c.steps}步${c.contextPct !== null ? ' · ' + c.contextPct + '%' : ''})</option>`);
      }
      const convOpts = convOptsList.join('');

      const selEl = modal.querySelector('#gn-conv-select');
      const bodyEl = modal.querySelector('.gn-modal-body');
      if (selEl) {
        if (selEl.__gnOptsHtml !== convOpts) {
          selEl.__gnOptsHtml = convOpts;
          selEl.innerHTML = convOpts;
        }
        if (selEl.value !== (hud.modalConvId || '')) {
          selEl.value = hud.modalConvId || '';
        }
      }

      const rawHit = (bd && bd.cacheHitPct !== undefined && bd.cacheHitPct !== null) ? bd.cacheHitPct : (modalConv ? modalConv.cacheHitPct : null);
      const hitText = rawHit !== null && rawHit !== undefined ? `${rawHit}%` : '—';
      const latestHitVal = (bd && bd.latestCacheHitPct != null) ? bd.latestCacheHitPct : (modalConv && modalConv.latestCacheHitPct != null ? modalConv.latestCacheHitPct : null);
      const cumHitVal = (bd && bd.cumulativeCacheHitPct != null) ? bd.cumulativeCacheHitPct : (modalConv && modalConv.cumulativeCacheHitPct != null ? modalConv.cumulativeCacheHitPct : null);
      const hitSubText = [
        latestHitVal != null ? `最新 ${latestHitVal}%` : '',
        cumHitVal != null ? `全程 ${cumHitVal}%` : ''
      ].filter(Boolean).join(' · ');
      const curSpd = (bd && bd.tokPerSec) || (modalConv && modalConv.tokPerSec) || 0;
      const curTtftMs = (bd && bd.ttftMs) || (modalConv && modalConv.ttftMs) || 0;
      const curEffSpd = (bd && bd.effectiveTokPerSec) || (modalConv && modalConv.effectiveTokPerSec) || 0;
      const spdSubText = [
        curTtftMs > 0 ? `TTFT ${(curTtftMs / 1000).toFixed(1)}s` : '',
        (curEffSpd > 0 && curEffSpd !== curSpd) ? `含首字 ${curEffSpd}` : ''
      ].filter(Boolean).join(' · ');
      const curStatsFs = Math.max(9, Math.min(16, Math.round((Number(hud.prefs.statsBarFontSize) || 10.5) * 2) / 2));

      const bodyHtml = `
        <div class="gn-box" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:8px 12px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="gn-ico-label" style="font-size:12px;font-weight:500;">${ICONS.type}<span>底部统计栏字体</span></span>
            <span class="gn-mono" data-gn-val="statsBarFontSize" style="font-size:11px;color:var(--muted-foreground,#8e8e93);">${curStatsFs}px</span>
          </div>
          <div class="gn-chip-row" style="margin-top:0;">
            <button type="button" class="gn-chip" data-gn-stats-fs-step="-0.5" title="缩小底部字体">－</button>
            ${[
              [10, '小'],
              [10.5, '默认'],
              [12, '中'],
              [13.5, '大'],
              [15, '超大']
            ].map(([sz, lbl]) => `<button type="button" class="gn-chip ${Math.abs(curStatsFs - sz) < 0.1 ? 'is-active' : ''}" data-gn-stats-fs="${sz}">${lbl}</button>`).join('')}
            <button type="button" class="gn-chip" data-gn-stats-fs-step="0.5" title="放大底部字体">＋</button>
          </div>
        </div>

        <div class="gn-stat-cards">
          <div class="gn-box">
            <div class="gn-kv-k">轮次 / 步数</div>
            <div class="gn-kv-v gn-mono" style="font-size:14.5px;">${(bd && bd.rounds) ?? (modalConv && modalConv.rounds) ?? 0} 轮 ${(bd && bd.steps) ?? (modalConv && modalConv.steps) ?? 0} 步</div>
          </div>
          <div class="gn-box">
            <div class="gn-kv-k">上下文占用</div>
            <div class="gn-kv-v gn-mono" style="font-size:14.5px;color:${pctColor(pct, false)};">${fmtTok(curTok)} / ${maxTok ? fmtTok(maxTok) : '?'} (${pct}%)</div>
          </div>
          <div class="gn-box">
            <div class="gn-kv-k">精准缓存命中率</div>
            <div class="gn-kv-v gn-mono" style="font-size:14.5px;color:#60a5fa;">${hitText}</div>
            ${hitSubText ? `<div class="gn-kv-k gn-mono" style="font-size:10px;margin-top:2px;">${esc(hitSubText)}</div>` : ''}
          </div>
          <div class="gn-box">
            <div class="gn-kv-k">实时生成速度</div>
            <div class="gn-kv-v gn-mono" style="font-size:14.5px;">${curSpd} tok/s</div>
            ${spdSubText ? `<div class="gn-kv-k gn-mono" style="font-size:10px;margin-top:2px;">${esc(spdSubText)}</div>` : ''}
          </div>
        </div>

        ${srvGroups.length > 0 ? `
          <div class="gn-box">
            <div class="gn-box-title"><span class="gn-ico-label">${ICONS.layers}<span>服务端上下文精准构成 (Language Server)</span></span><span class="gn-mono" style="color:var(--muted-foreground,#a1a1aa);font-weight:500;">${fmtTok(curTok)} tok</span></div>
            ${srvGroups.map((g) => {
              const gp = curTok > 0 ? Math.min(100, Math.round((g.numTokens / curTok) * 1000) / 10) : 0;
              return `
                <div class="gn-bar-row">
                  <div class="gn-bar-meta"><span style="color:var(--foreground,#e4e4e7);">${esc(g.name)}</span><span class="gn-mono" style="color:var(--muted-foreground,#a1a1aa);">${fmtTok(g.numTokens)} tok (${gp}%)</span></div>
                  <div class="gn-bar-track"><div class="gn-bar-fill" style="width:${Math.max(1.5, gp)}%;background:color-mix(in srgb, var(--foreground, #e4e4e7) 68%, transparent);"></div></div>
                </div>`;
            }).join('')}
          </div>
        ` : ''}

        ${(groups.length > 0 || getOtherRememberedAccounts().length > 0) ? `
          <div class="gn-box">
            <div class="gn-box-title"><span class="gn-ico-label">${ICONS.zap}<span>模型额度与重置时间</span></span><span style="font-size:11px;color:var(--muted-foreground,#8e8e93);font-weight:400;">${esc((modalConv && modalConv.modelLabel) || '')}</span></div>
            ${groups.length > 0 ? `
              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;">
                ${groups.map((g) => `
                  <div style="padding:10px 11px;border-radius:8px;background:color-mix(in srgb, var(--foreground, #fff) 3%, transparent);border:1px solid var(--border, rgba(255,255,255,0.07));">
                    <div style="font-size:11.5px;font-weight:600;margin-bottom:7px;">${esc(g.label)}</div>
                    ${(g.buckets || []).map((b) => {
                      const rem = b.remainingPct ?? 0;
                      const col = pctColor(rem, true);
                      const winText = b.windowLabel === '5-hour'
                        ? '5h 额度'
                        : (b.windowLabel === 'Weekly' ? '周额度' : (b.windowLabel || 'Quota'));
                      return `
                        <div class="gn-bar-row">
                          <div class="gn-bar-meta"><span>${esc(winText)}</span><span class="gn-mono" style="color:${col};">${rem}%</span></div>
                          <div class="gn-bar-track"><div class="gn-bar-fill" style="width:${Math.max(2, rem)}%;background:${col};"></div></div>
                          <div style="font-size:9.5px;opacity:.6;text-align:right;">${esc(fmtResetCountdown(b.resetMs || b.resetAtIso || b.resetAtMs))}</div>
                        </div>`;
                    }).join('')}
                  </div>
                `).join('')}
              </div>
            ` : ''}
            ${getOtherRememberedAccounts().length > 0 ? `
              <div class="gn-other-accounts" style="margin-top:10px;padding-top:8px;">
                <div class="gn-other-accounts-title gn-ico-label" style="font-size:11px;margin-bottom:6px;">${ICONS.users}<span>已记住的其他账号 (${getOtherRememberedAccounts().length})</span></div>
                <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;">
                  ${getOtherRememberedAccounts().map((acc) => {
                    const ago = fmtRelativeAgo(acc.updatedAtMs);
                    const accGroups = Array.isArray(acc.groups) ? acc.groups : [];
                    return `
                      <div class="gn-other-acc-card" style="padding:8px;margin-bottom:0;">
                        <div class="gn-other-acc-head" style="margin-bottom:4px;">
                          <span class="gn-other-acc-email" style="font-size:11px;" title="${esc(acc.email)}">${esc(acc.email)}</span>
                          <span style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                            ${acc.planName ? `<span style="font-size:9.5px;opacity:.68;">${esc(acc.planName)}</span>` : ''}
                            ${ago ? `<span style="font-size:9.5px;opacity:.55;">${esc(ago)}</span>` : ''}
                            <button type="button" class="gn-del-btn" data-gn-forget-account="${esc(acc.email)}" title="移除此账号记录">×</button>
                          </span>
                        </div>
                        ${accGroups.map((g) => {
                          const shortLbl = String(g.label || 'Quota').replace(/\s*models?\s*/gi, '').trim();
                          return (g.buckets || []).map((b) => {
                            const rem = typeof b.remainingPct === 'number' ? b.remainingPct : null;
                            if (rem === null) return '';
                            const winText = b.windowKind === '5h' || b.windowLabel === '5-hour'
                              ? '5h'
                              : (b.windowKind === 'weekly' || b.windowLabel === 'Weekly' ? '周' : (b.windowLabel || ''));
                            const st = fmtAccountResetStatus(b.resetMs || b.resetAtMs || b.resetAtIso);
                            const col = st.expired ? '#10b981' : pctColor(rem, true);
                            return `
                              <div class="gn-bar-row" style="margin-bottom:4px;">
                                <div class="gn-bar-meta" style="font-size:10.5px;"><span>${esc(shortLbl)} ${esc(winText)}</span><span class="gn-mono" style="color:${col};font-weight:700;">剩 ${rem}%</span></div>
                                <div class="gn-bar-track"><div class="gn-bar-fill" style="width:${Math.max(2, rem)}%;background:${col};"></div></div>
                                ${st.text ? `<div class="${st.expired ? 'gn-reset-expired' : ''}" style="font-size:9.5px;text-align:right;${st.expired ? '' : 'opacity:.65;'}">${esc(st.text)}</div>` : ''}
                              </div>`;
                          }).join('');
                        }).join('')}
                      </div>`;
                  }).join('')}
                </div>
              </div>
            ` : ''}
          </div>
        ` : ''}

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;">
          <div class="gn-box">
            <div class="gn-box-title"><span class="gn-ico-label">${ICONS.wrench}<span>活跃窗口工具消耗</span></span></div>
            ${cats.length > 0 ? cats.map((c) => `
              <div class="gn-row-line">
                <span>${esc(c.label)} (${c.count})</span>
                <span class="gn-mono" style="opacity:.85;">~${fmtTok(c.estTokens)} tok</span>
              </div>
            `).join('') : '<div style="font-size:11.5px;opacity:.6;">等待 sidecar 详细拆解或暂无工具调用</div>'}
          </div>

          <div class="gn-box">
            <div class="gn-box-title"><span class="gn-ico-label">${ICONS.book}<span>已加载技能与压缩状态</span></span><span style="color:var(--muted-foreground,#8e8e93);font-weight:400;">压缩 ${(bd && bd.compactCount) ?? (modalConv && modalConv.compactions) ?? 0} 次</span></div>
            ${skills.length > 0 ? skills.map((s) => `
              <div class="gn-row-line"><span>${esc(s.name)}</span><span class="gn-mono">~${fmtTok(s.estTokens)} tok</span></div>
            `).join('') : '<div style="font-size:11.5px;opacity:.6;">当前窗口未额外加载 SKILL.md</div>'}
          </div>
        </div>

        ${heavy.length > 0 ? `
          <div class="gn-box">
            <div class="gn-box-title"><span class="gn-ico-label">${ICONS.flame}<span>最重步骤 Top 5</span></span></div>
            ${heavy.map((s, i) => `
              <div class="gn-row-line">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">#${i + 1} [${esc(s.tool)}] ${esc(s.target)}</span>
                <span class="gn-mono" style="flex-shrink:0;">~${fmtTok(s.estTokens)} tok</span>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${topFiles.length > 0 ? `
          <div class="gn-box">
            <div class="gn-box-title"><span class="gn-ico-label">${ICONS.file}<span>高频读写文件</span></span></div>
            ${topFiles.map((f) => `
              <div class="gn-row-line">
                <span class="gn-mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.label)} (读${f.readCount}/写${f.editCount})</span>
                <span class="gn-mono" style="flex-shrink:0;">~${fmtTok(f.estTokens)} tok</span>
              </div>
            `).join('')}
          </div>
        ` : ''}

        <div style="font-size:11px;opacity:.68;display:flex;justify-content:space-between;align-items:center;">
          <span>提示：也可在右上角扩展 / Sidecar 面板打开完整「反重力观察窗」侧栏（按 Esc 关闭本窗口）。</span>
          <span class="gn-mono">总输入 ${fmtTok((bd && bd.totalInputTokens) ?? (modalConv && modalConv.inputTokens) ?? 0)} · 缓存 ${fmtTok((bd && bd.totalCacheReadTokens) ?? (modalConv && modalConv.cacheReadTokens) ?? 0)} · 输出 ${fmtTok((bd && bd.totalOutputTokens) ?? (modalConv && modalConv.outputTokens) ?? 0)}</span>
        </div>
      `;

      if (bodyEl && bodyEl.__gnBodyHtml !== bodyHtml) {
        const prevScrollTop = bodyEl.scrollTop || 0;
        bodyEl.__gnBodyHtml = bodyHtml;
        bodyEl.innerHTML = bodyHtml;
        bodyEl.scrollTop = prevScrollTop;
      }
    }

    // ---- Component C: Daily Token Usage Modal ----
    function ensureDailyTokensModal() {
      if (hudDisposed) return null;
      let modal = document.getElementById(IDS.dailyModal);
      if (modal || !document.body) return modal;
      modal = document.createElement('div');
      modal.id = IDS.dailyModal;
      modal.innerHTML = `
        <div class="gn-modal-card">
          <div class="gn-modal-head">
            <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1;flex-wrap:wrap;">
              <span class="gn-ico-label" style="font-size:13.5px;font-weight:600;white-space:nowrap;">${ICONS.calendar}<span>每日 Token 使用量</span></span>
              <div style="display:flex;align-items:center;gap:4px;">
                <button type="button" class="gn-chip" data-gn-daily-days="7">近 7 天</button>
                <button type="button" class="gn-chip" data-gn-daily-days="14">近 14 天</button>
                <button type="button" class="gn-chip" data-gn-daily-days="30">近 30 天</button>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:4px;">
              <button type="button" class="gn-chip" data-gn-daily-refresh="1">${ICONS.refresh}<span>刷新</span></button>
              <button type="button" class="gn-icon-btn" data-gn-close-daily="1" title="关闭 (Esc)">${ICONS.close}</button>
            </div>
          </div>
          <div class="gn-modal-body" id="gn-daily-modal-body"></div>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-gn-close-daily]')) {
          closeDailyTokensModal();
          return;
        }
        const rangeBtn = e.target.closest('[data-gn-daily-days]');
        if (rangeBtn) {
          const nextDays = Number(rangeBtn.getAttribute('data-gn-daily-days')) || 14;
          if (nextDays !== hud.dailyDays) {
            hud.dailyDays = nextDays;
            loadDailyTokensData(false);
          }
          return;
        }
        if (e.target.closest('[data-gn-daily-refresh]')) {
          loadDailyTokensData(true);
        }
      });
      document.body.appendChild(modal);
      return modal;
    }

    async function loadDailyTokensData(forceRefresh = false) {
      if (hudDisposed) return;
      const reqDays = hud.dailyDays || 14;
      const seq = ++hud.dailyModalSeq;
      hud.dailyLoading = true;
      renderDailyTokensModal();
      try {
        const res = await invokeHud('neko-hud:get-daily-tokens', reqDays, Boolean(forceRefresh));
        if (hudDisposed) return;
        if (seq === hud.dailyModalSeq && hud.dailyDays === reqDays && res && res.ok) {
          hud.dailyData = res;
        }
      } catch {} finally {
        if (!hudDisposed && seq === hud.dailyModalSeq) {
          hud.dailyLoading = false;
          renderDailyTokensModal();
        }
      }
    }

    async function openDailyTokensModal() {
      if (hudDisposed) return;
      if (hud.modalOpen) closeObserverModal();
      const modal = ensureDailyTokensModal();
      if (!modal) return;
      hud.dailyModalOpen = true;
      modal.classList.add('is-open');
      syncNativeOverlayState();
      renderDailyTokensModal();
      await loadDailyTokensData(true);
    }

    function closeDailyTokensModal() {
      hud.dailyModalOpen = false;
      const modal = document.getElementById(IDS.dailyModal);
      if (modal) modal.classList.remove('is-open');
      syncNativeOverlayState();
    }

    function renderDailyTokensModal() {
      const modal = document.getElementById(IDS.dailyModal);
      if (!modal || !hud.dailyModalOpen) return;

      const rangeBtns = modal.querySelectorAll('[data-gn-daily-days]');
      for (const btn of rangeBtns) {
        const d = Number(btn.getAttribute('data-gn-daily-days'));
        btn.classList.toggle('is-active', d === (hud.dailyDays || 14));
      }

      const bodyEl = modal.querySelector('#gn-daily-modal-body');
      if (!bodyEl) return;

      const data = hud.dailyData;
      if (!data) {
        bodyEl.innerHTML = `<div class="gn-box" style="text-align:center;padding:24px 12px;opacity:.78;">${hud.dailyLoading ? '正在统计本地会话的每日 Token 使用量…' : '暂无每日 Token 统计数据'}</div>`;
        return;
      }

      const today = data.today || { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, rounds: 0, conversations: 0 };
      const yesterday = data.yesterday || { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, rounds: 0, conversations: 0 };
      const rs = data.rangeSummary || { days: hud.dailyDays, totalTokens: 0, activeDays: 0, avgPerActiveDay: 0, peakTokens: 0, cacheHitPct: null };
      const all = data.allTimeSummary || { totalTokens: 0, activeDays: 0 };
      const days = Array.isArray(data.days) ? data.days : [];
      const maxDayTokens = Math.max(1, Number(rs.peakTokens) || 0, ...days.map((d) => Number(d.totalTokens) || 0));

      const bodyHtml = `
        <div class="gn-stat-cards">
          <div class="gn-box">
            <div class="gn-kv-k">今日已用 Token</div>
            <div class="gn-kv-v gn-mono" style="font-size:14.5px;color:var(--foreground,#ededed);">${fmtTok(today.totalTokens)}</div>
            <div class="gn-kv-k" style="margin-top:3px;">${today.conversations || 0} 对话 · ${today.rounds || 0} 轮</div>
          </div>
          <div class="gn-box">
            <div class="gn-kv-k">昨日使用 Token</div>
            <div class="gn-kv-v gn-mono" style="font-size:14.5px;">${fmtTok(yesterday.totalTokens)}</div>
            <div class="gn-kv-k" style="margin-top:3px;">${yesterday.conversations || 0} 对话 · ${yesterday.rounds || 0} 轮</div>
          </div>
          <div class="gn-box">
            <div class="gn-kv-k">近 ${rs.days} 天累计</div>
            <div class="gn-kv-v gn-mono" style="font-size:14.5px;color:#60a5fa;">${fmtTok(rs.totalTokens)}</div>
            <div class="gn-kv-k" style="margin-top:3px;">活跃 ${rs.activeDays}/${rs.days} 天${rs.cacheHitPct !== null ? ` · 命中 ${rs.cacheHitPct}%` : ''}</div>
          </div>
          <div class="gn-box">
            <div class="gn-kv-k">活跃日均消耗</div>
            <div class="gn-kv-v gn-mono" style="font-size:14.5px;color:#34d399;">${fmtTok(rs.avgPerActiveDay)}</div>
            <div class="gn-kv-k" style="margin-top:3px;">历史总计 ${fmtTok(all.totalTokens)}</div>
          </div>
        </div>

        <div class="gn-box">
          <div class="gn-box-title">
            <span class="gn-ico-label">${ICONS.calendar}<span>最近 ${rs.days} 天每日明细${hud.dailyLoading ? ' (同步中…)' : ''}</span></span>
            <div class="gn-daily-legend">
              <span><i class="gn-daily-dot" style="background:#60a5fa;"></i>缓存读</span>
              <span><i class="gn-daily-dot" style="background:color-mix(in srgb, var(--foreground, #e4e4e7) 65%, transparent);"></i>新输入</span>
              <span><i class="gn-daily-dot" style="background:#34d399;"></i>输出</span>
            </div>
          </div>
          ${days.length > 0 ? days.map((d) => {
            const tot = Number(d.totalTokens) || 0;
            const barTotalPct = tot > 0 ? Math.max(2, Math.round((tot / maxDayTokens) * 1000) / 10) : 0;
            const cacheW = tot > 0 ? Math.round(((d.cacheReadTokens || 0) / tot) * barTotalPct * 10) / 10 : 0;
            const inW = tot > 0 ? Math.round(((d.inputTokens || 0) / tot) * barTotalPct * 10) / 10 : 0;
            const outW = Math.max(0, Math.round((barTotalPct - cacheW - inW) * 10) / 10);
            const tag = d.isToday ? '今天' : (d.isYesterday ? '昨天' : d.weekday);
            const hitStr = d.cacheHitPct !== null && d.cacheHitPct !== undefined ? `命中 ${d.cacheHitPct}%` : '';
            const modelStr = d.topModel ? `主力 ${d.topModel}` : '';
            const subAgentStr = d.subagentTokens > 0 ? `含子代理 ${fmtTok(d.subagentTokens)}` : '';
            return `
              <div class="gn-daily-row ${d.isToday ? 'is-today' : ''}">
                <div class="gn-daily-row-top">
                  <div class="gn-daily-date">
                    <span class="gn-mono">${esc(d.date)}</span>
                    <span class="gn-daily-tag">${esc(tag)}</span>
                    ${tot > 0 || d.rounds > 0 ? `<span style="font-size:10.5px;font-weight:500;opacity:.75;">${d.conversations || 0}会话 · ${d.rounds || 0}轮 · ${d.steps || 0}步</span>` : '<span style="font-size:10.5px;font-weight:500;opacity:.45;">无记录</span>'}
                  </div>
                  <div class="gn-mono" style="font-weight:800;font-size:12.5px;${tot === 0 ? 'opacity:.45;' : ''}">${tot > 0 ? `${fmtTok(tot)} tok` : '0 tok'}</div>
                </div>
                <div class="gn-daily-bar-wrap">
                  ${cacheW > 0 ? `<div class="gn-daily-seg" style="width:${cacheW}%;background:#60a5fa;"></div>` : ''}
                  ${inW > 0 ? `<div class="gn-daily-seg" style="width:${inW}%;background:color-mix(in srgb, var(--foreground, #e4e4e7) 65%, transparent);"></div>` : ''}
                  ${outW > 0 ? `<div class="gn-daily-seg" style="width:${outW}%;background:#34d399;"></div>` : ''}
                </div>
                ${tot > 0 ? `
                  <div class="gn-daily-sub gn-mono">
                    <span>新输入 ${fmtTok(d.inputTokens)} · 缓存 ${fmtTok(d.cacheReadTokens)} · 输出 ${fmtTok(d.outputTokens)}</span>
                    <span>${[hitStr, modelStr, subAgentStr].filter(Boolean).map((s) => esc(s)).join(' · ')}</span>
                  </div>
                ` : ''}
              </div>`;
          }).join('') : '<div style="font-size:11.5px;opacity:.65;">暂无记录</div>'}
        </div>

        <div style="font-size:11px;opacity:.68;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
          <span>按本地时间自然日统计全部本地会话 transcript（含子代理）；按 Esc 关闭窗口。</span>
          <span class="gn-mono">${rs.peakDate ? `峰值 ${esc(rs.peakDate)} (${fmtTok(rs.peakTokens)})` : ''}${data.fallback ? ' · 本地直读兜底' : ''}</span>
        </div>
      `;

      if (bodyEl.__gnDailyHtml !== bodyHtml) {
        const prevTop = bodyEl.scrollTop || 0;
        bodyEl.__gnDailyHtml = bodyHtml;
        bodyEl.innerHTML = bodyHtml;
        bodyEl.scrollTop = prevTop;
      }
    }

    // ---- Telemetry Loop ----
    let refreshInFlight = false;
    async function refreshTelemetry(force = false) {
      if (hudDisposed) return;
      syncActiveConversation();
      const isPriority = Boolean(force && force !== 'busy');
      if (refreshInFlight && !isPriority) return;
      refreshInFlight = true;
      const reqConvId = detectActiveConvId();
      const reqSeq = hud.refreshSeq;
      try {
        const data = await invokeHud('neko-hud:get-state', reqConvId, force);
        if (hudDisposed || reqSeq !== hud.refreshSeq || detectActiveConvId() !== reqConvId) {
          return;
        }
        if (data && data.ok) {
          if (reqConvId) {
            if (data.conv && data.conv.id && String(data.conv.id).toLowerCase() !== reqConvId) {
              data.conv = null;
            }
          } else {
            data.conv = null;
          }
          hud.state = data;
          if (data.hudCdp && typeof data.hudCdp === 'object') {
            const nextCdpEnabled = Boolean(data.hudCdp.cdpEnabled);
            const nextAutoPatch = Boolean(data.hudCdp.autoPatchShortcuts);
            const cdpFlagChanged = nextCdpEnabled !== (hud.prefs.cdpInjectionEnabled !== false);
            hud.prefs.cdpInjectionEnabled = nextCdpEnabled;
            hud.prefs.cdpAutoPatchShortcuts = nextAutoPatch;
            if (cdpFlagChanged && hud.panelMode === 'settings') {
              renderSettingsPanel();
            }
          }
          ensureStatsBar();
          updatePetWidget();
          if (hud.modalOpen) renderObserverModal();
        }
      } catch {} finally {
        refreshInFlight = false;
      }
    }

    function disposeHud() {
      if (hudDisposed) return;
      hudDisposed = true;
      try { hudAbort.abort(); } catch {}

      if (domMutationObs) {
        try { domMutationObs.disconnect(); } catch {}
        domMutationObs = null;
      }
      if (domObsThrottleTimer) {
        clearTimeout(domObsThrottleTimer);
        domObsThrottleTimer = null;
      }
      if (domObsRafId && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(domObsRafId); } catch {}
        domObsRafId = 0;
      }
      domObsRafScheduled = false;
      if (hud.chatPaneResizeObs) {
        try { hud.chatPaneResizeObs.disconnect(); } catch {}
        hud.chatPaneResizeObs = null;
        hud.chatPaneObservedEl = null;
      }
      if (hud.pollTimer) {
        clearInterval(hud.pollTimer);
        hud.pollTimer = null;
      }
      if (audioSuspendTimer) {
        clearTimeout(audioSuspendTimer);
        audioSuspendTimer = null;
      }
      if (windowResizeTimer) {
        clearTimeout(windowResizeTimer);
        windowResizeTimer = null;
      }
      for (const tid of navSyncTimers) {
        clearTimeout(tid);
      }
      navSyncTimers.clear();
      for (const timerKey of [
        'reviewBubbleTimer',
        'reviewConfirmRefreshTimer',
        'patSaveTimer',
        'pokeBubbleTimer',
        'turnBubbleTimer',
        'bubbleFadeTimer',
        'turnEndTimer',
        'celebrateTimer',
        'pokeTimer',
        'settingsNoticeTimer',
        'sidePaneIpcTimer',
        'sidePaneResizeTimer'
      ]) {
        if (hud[timerKey]) {
          clearTimeout(hud[timerKey]);
          hud[timerKey] = null;
        }
      }

      hud.patSaveDirty = false;
      if (hud.overlayActiveSent) {
        hud.modalOpen = false;
        hud.dailyModalOpen = false;
        hud.isDraggingPet = false;
        hud.overlayActiveSent = false;
        try {
          invokeHud('neko-hud:set-overlay-active', false).catch(() => {});
        } catch {}
      }

      if (audioCtx) {
        const ctxToClose = audioCtx;
        audioCtx = null;
        try {
          if (ctxToClose.state !== 'closed' && typeof ctxToClose.close === 'function') {
            Promise.resolve(ctxToClose.close()).catch(() => {});
          }
        } catch {}
      }

      for (const id of [IDS.style, IDS.stats, IDS.petRoot, IDS.modal, IDS.dailyModal]) {
        try {
          const el = document.getElementById(id);
          if (el) el.remove();
        } catch {}
      }
      try {
        document.querySelectorAll('.gn-particle, input[data-gn-file-picker="1"]').forEach((el) => {
          try { el.remove(); } catch {}
        });
      } catch {}

      if (RUNTIME_MODE === 'cdp') {
        if (getDocHudMode() === 'cdp') {
          setDocHudMode('');
        }
        try {
          if (window.__GEMINI_NEKO_HUD_DISPOSE__ === disposeHud) {
            delete window.__GEMINI_NEKO_HUD_DISPOSE__;
          }
        } catch {}
        try {
          if (window.__GEMINI_NEKO_CDP_SIG__ === CDP_INSTANCE_SIG) {
            delete window.__GEMINI_NEKO_CDP_SIG__;
          }
        } catch {}
      }
    }

    if (RUNTIME_MODE === 'cdp') {
      window.__GEMINI_NEKO_HUD_DISPOSE__ = disposeHud;
      try {
        document.addEventListener('gemini-neko-hud-dispose-cdp', () => {
          disposeHud();
        }, { signal: hudAbort.signal });
      } catch {}
    }

    async function bootHud() {
      try {
        const boot = await invokeHud('neko-hud:get-boot');
        if (hudDisposed) return;
        if (boot && boot.prefs) hud.prefs = { ...hud.prefs, ...boot.prefs };
        if (boot && boot.frames) hud.frames = boot.frames;
        if (boot && boot.defaultFrames) hud.defaultFrames = boot.defaultFrames;
        if (boot && boot.builtinSkins) hud.builtinSkins = boot.builtinSkins;
        if (boot && boot.sounds) hud.soundsB64 = boot.sounds;
        if (boot && boot.customAudio) hud.customAudio = boot.customAudio;
        if (boot && boot.customSounds) {
          hud.customSounds = boot.customSounds;
        } else if (boot && boot.customAudio) {
          hud.customSounds = { press: null, release: boot.customAudio, complete: null, review: null };
        }
      } catch {}

      if (hudDisposed) return;

      const startDom = () => {
        if (hudDisposed || !document.body) return;
        if (RUNTIME_MODE === 'asar' && getDocHudMode() === 'cdp') {
          try {
            document.dispatchEvent(new CustomEvent('gemini-neko-hud-dispose-cdp'));
          } catch {}
        }
        setDocHudMode(RUNTIME_MODE);

        syncActiveConversation();
        injectStyles();
        ensureStatsBar();
        mountPetWidget();
        refreshTelemetry(true);

        // IME composition tracking + lazy audio unlock
        document.addEventListener('compositionstart', () => {
          hud.composing = true;
        }, { capture: true, signal: hudAbort.signal });
        document.addEventListener('compositionend', () => {
          hud.composing = false;
        }, { capture: true, signal: hudAbort.signal });

        const audioUnlock = (ev) => {
          if (hud.composing || (ev && (ev.isComposing === true || ev.keyCode === 229))) return;
          if (!hud.prefs.soundEnabled) return;
          warmActiveSounds();
          document.removeEventListener('pointerdown', audioUnlock, true);
          document.removeEventListener('keydown', audioUnlock, true);
        };
        document.addEventListener('pointerdown', audioUnlock, { capture: true, signal: hudAbort.signal });
        document.addEventListener('keydown', audioUnlock, { capture: true, signal: hudAbort.signal });
        document.addEventListener('visibilitychange', () => {
          if (document.hidden) suspendAudioNow();
          else refreshTelemetry(false);
        }, { signal: hudAbort.signal });

        let sidePaneIpcInFlight = false;
        const queryNativeSidePaneBounds = (force) => {
          if (hudDisposed || RUNTIME_MODE === 'cdp' || hud.prefs.avoidSidePane === false) return;
          const now = Date.now();
          if (sidePaneIpcInFlight) return;
          if (!force && (now - (hud.sidePaneLastIpcAt || 0)) < 160) return;
          sidePaneIpcInFlight = true;
          hud.sidePaneLastIpcAt = now;
          try {
            invokeHud('neko-hud:get-side-pane-bounds').then((res) => {
              sidePaneIpcInFlight = false;
              if (hudDisposed || !res || typeof res !== 'object') return;
              const prev = hud.nativeSidePane || {};
              const nextActive = Boolean(res.active);
              const nextLeft = Number(res.left) || 0;
              hud.nativeSidePane = {
                active: nextActive,
                left: nextLeft,
                rightInset: Number(res.rightInset) || 0,
                top: Number(res.top) || 0,
                bottom: Number(res.bottom) || 0,
                ts: Date.now()
              };
              if (Boolean(prev.active) !== nextActive || Number(prev.left) !== nextLeft) {
                syncSidePanePosition(false);
              }
            }).catch(() => {
              sidePaneIpcInFlight = false;
            });
          } catch {
            sidePaneIpcInFlight = false;
          }
        };
        hud.refreshNativeSidePane = queryNativeSidePaneBounds;

        const scheduleNativeSidePaneQuery = (delayMs = 160) => {
          if (hudDisposed || RUNTIME_MODE === 'cdp' || hud.sidePaneIpcTimer) return;
          hud.sidePaneIpcTimer = setTimeout(() => {
            hud.sidePaneIpcTimer = null;
            queryNativeSidePaneBounds(false);
          }, delayMs);
        };

        const syncSidePanePosition = (isContinuousResize) => {
          if (hudDisposed || hud.isDraggingPet) return;
          const vw = Math.max(200, window.innerWidth || 1280);
          const vh = Math.max(200, window.innerHeight || 800);
          const side = detectRightSidePane(vw, vh);
          if (side.inset !== hud.lastSidePaneInset) {
            hud.lastSidePaneInset = side.inset;
            const petRoot = document.getElementById(IDS.petRoot);
            if (isContinuousResize && petRoot) {
              petRoot.classList.add('is-resizing');
              if (hud.sidePaneResizeTimer) clearTimeout(hud.sidePaneResizeTimer);
              hud.sidePaneResizeTimer = setTimeout(() => {
                hud.sidePaneResizeTimer = null;
                const el = document.getElementById(IDS.petRoot);
                if (el) el.classList.remove('is-resizing');
              }, 120);
            }
            applyPetPositionFromAnchor(side);
          }
        };

        const ensureChatPaneResizeObserver = () => {
          if (hudDisposed || typeof ResizeObserver !== 'function') return;
          let target = null;
          try {
            const inputBox = findVisibleEl('[data-testid="agent-input-box"]');
            if (inputBox) {
              const vw = Math.max(200, window.innerWidth || 1280);
              const vh = Math.max(200, window.innerHeight || 800);
              let cur = inputBox;
              for (let i = 0; i < 12 && cur && cur.parentElement && cur.parentElement !== document.body; i++) {
                const pr = cur.parentElement.getBoundingClientRect();
                const cr = cur.getBoundingClientRect();
                if (pr && cr && cr.height >= vh * 0.45 && pr.right >= vw - 48 && cr.right < pr.right - 20) {
                  target = cur;
                  break;
                }
                cur = cur.parentElement;
              }
              if (!target) target = inputBox.parentElement || inputBox;
            }
          } catch {}
          if (!target) target = document.body;
          if (target === hud.chatPaneObservedEl && hud.chatPaneResizeObs) return;
          if (hud.chatPaneResizeObs) {
            try { hud.chatPaneResizeObs.disconnect(); } catch {}
          }
          try {
            const ro = new ResizeObserver(() => {
              if (hudDisposed) return;
              syncSidePanePosition(true);
              scheduleNativeSidePaneQuery(160);
            });
            ro.observe(target);
            hud.chatPaneResizeObs = ro;
            hud.chatPaneObservedEl = target;
          } catch {}
        };

        const DOM_MUTATION_THROTTLE_MS = 150;
        const runDomMutationWork = () => {
          domObsLastRunAt = Date.now();
          if (hudDisposed) return;
          syncActiveConversation();
          if (mountStatsBarOnly()) updateStatsBar();
          if (hud.prefs.enabled !== false && !document.getElementById(IDS.petRoot)) {
            mountPetWidget();
          }
          ensureChatPaneResizeObserver();
          syncSidePanePosition(false);
          scheduleNativeSidePaneQuery(160);
          syncReviewAlertState();
          syncThinkingTransition();
          updatePetPoseDom();
        };
        const scheduleDomMutationRaf = () => {
          if (hudDisposed || domObsRafScheduled) return;
          domObsRafScheduled = true;
          domObsRafId = requestAnimationFrame(() => {
            domObsRafId = 0;
            domObsRafScheduled = false;
            if (!hudDisposed) runDomMutationWork();
          });
        };
        domMutationObs = new MutationObserver(() => {
          if (hudDisposed || domObsRafScheduled) return;
          const elapsed = Date.now() - domObsLastRunAt;
          if (elapsed >= DOM_MUTATION_THROTTLE_MS) {
            if (domObsThrottleTimer) {
              clearTimeout(domObsThrottleTimer);
              domObsThrottleTimer = null;
            }
            scheduleDomMutationRaf();
          } else if (!domObsThrottleTimer) {
            domObsThrottleTimer = setTimeout(() => {
              domObsThrottleTimer = null;
              scheduleDomMutationRaf();
            }, Math.max(16, DOM_MUTATION_THROTTLE_MS - elapsed));
          }
        });
        domMutationObs.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-cascade-id', 'hidden', 'aria-hidden', 'data-browser-hole', 'data-visible']
        });

        ensureChatPaneResizeObserver();
        queryNativeSidePaneBounds(true);

        const scheduleNavSync = () => {
          if (hudDisposed) return;
          syncActiveConversation();
          for (const delay of [25, 110, 260]) {
            const tid = setTimeout(() => {
              navSyncTimers.delete(tid);
              if (!hudDisposed) syncActiveConversation();
            }, delay);
            navSyncTimers.add(tid);
          }
        };

        window.addEventListener('popstate', scheduleNavSync, { signal: hudAbort.signal });
        window.addEventListener('hashchange', scheduleNavSync, { signal: hudAbort.signal });
        window.addEventListener('beforeunload', () => {
          hud.modalOpen = false;
          hud.dailyModalOpen = false;
          hud.isDraggingPet = false;
          syncNativeOverlayState();
        }, { signal: hudAbort.signal });

        window.addEventListener('resize', () => {
          if (hudDisposed) return;
          if (windowResizeTimer) clearTimeout(windowResizeTimer);
          windowResizeTimer = setTimeout(() => {
            windowResizeTimer = null;
            if (hudDisposed) return;
            requestAnimationFrame(() => {
              if (hudDisposed) return;
              applyPetPositionFromAnchor();
              scheduleNativeSidePaneQuery(60);
            });
          }, 90);
        }, { signal: hudAbort.signal });

        document.addEventListener('click', (e) => {
          if (hudDisposed) return;
          const petRoot = document.getElementById(IDS.petRoot);
          const modalEl = document.getElementById(IDS.modal);
          const dailyModalEl = document.getElementById(IDS.dailyModal);
          if (hud.panelMode && petRoot && !petRoot.contains(e.target)) {
            hud.panelMode = '';
            syncPanelVisibility();
          }
          if ((petRoot && petRoot.contains(e.target)) || (modalEl && modalEl.contains(e.target)) || (dailyModalEl && dailyModalEl.contains(e.target))) {
            return;
          }
          if (hud.activeReview && isConfirmControlTarget(e.target)) {
            markActiveReviewConfirmed();
          }
          if (e.target && typeof e.target.closest === 'function') {
            if (e.target.closest('[data-testid="new-conversation-button"], [data-testid="conversation-row-sidebar"], [data-testid="project-group"], a[href="/"], a[href^="/c/"], button')) {
              scheduleNavSync();
            }
          }
        }, { capture: true, signal: hudAbort.signal });

        document.addEventListener('keydown', (e) => {
          if (hudDisposed) return;
          if (e.target && e.target.id === 'gn-custom-dialogue-input') return;
          if (e.key === 'Escape') {
            if (hud.dailyModalOpen) {
              closeDailyTokensModal();
              return;
            }
            if (hud.modalOpen) {
              closeObserverModal();
              return;
            }
            if (hud.panelMode) {
              hud.panelMode = '';
              syncPanelVisibility();
              return;
            }
            if (hud.bubbleStage > 0) {
              clearTurnBubbleTimer();
              clearReviewBubbleTimer();
              clearPokeBubbleTimer();
              hud.bubbleStage = 0;
              hud.turnSummary = null;
              renderThoughtBubbleContent(false);
              return;
            }
          }
          if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'O' || e.key === 'o')) {
            scheduleNavSync();
          }
        }, { capture: true, signal: hudAbort.signal });

        let pollTick = 0;
        hud.pollTimer = setInterval(() => {
          if (hudDisposed) return;
          pollTick += 1;
          const switched = syncActiveConversation();
          if (mountStatsBarOnly()) updateStatsBar();
          syncSidePanePosition(false);
          if (pollTick % 4 === 0 && hud.prefs.avoidSidePane !== false) {
            queryNativeSidePaneBounds(false);
          }
          syncReviewAlertState();
          syncThinkingTransition();
          updatePetPoseDom();
          if (!switched && pollTick % 6 === 0) {
            const busy = isThinkingNow() || Boolean(hud.activeReview);
            refreshTelemetry(busy ? 'busy' : false);
          }
        }, 250);
      };

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startDom, { once: true, signal: hudAbort.signal });
      } else {
        startDom();
      }
    }

    bootHud();
  } catch (err) {
    try { console.error('[Gemini-Neko-HUD] preload error:', err); } catch {}
  }
})();
// ===== GEMINI_NEKO_HUD_END =====
