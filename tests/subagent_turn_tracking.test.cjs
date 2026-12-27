'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AgyCockpitServer, isEntryThinking, processTranscriptLine } = require('../sidecars/neko-cockpit/server.cjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `neko-subagent-${prefix}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeServerWithPaths(t, prefix) {
  const root = makeTempDir(t, prefix);
  const appDataDir = path.join(root, 'app');
  const brainDir = path.join(appDataDir, 'brain');
  const pluginDir = path.join(root, 'plugin');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });

  const server = new AgyCockpitServer({
    appDataDir,
    brainDir,
    dataDir: path.join(root, 'data'),
    port: 0
  });
  server.getQuotaStoragePaths = () => ({
    baselinesPath: path.join(pluginDir, 'turn_baselines.json'),
    logPath: path.join(pluginDir, 'prompt_quota_log.json'),
    historyPath: path.join(pluginDir, 'quota_history.json'),
    resetGeminiCachePath: path.join(pluginDir, 'resetgemini_cache.json'),
    accountQuotasPath: path.join(pluginDir, 'account_quotas.json')
  });
  server.refreshQuotaSummary = async () => server.cachedQuota;
  return { server, root, brainDir, pluginDir };
}

function setQuota(server, rem5h, remWeek) {
  server.cachedQuota = {
    source: 'quota_summary',
    fetchedAtMs: Date.now(),
    groups: [
      {
        key: 'gemini',
        label: 'Gemini Models',
        buckets: [
          { windowKind: '5h', remainingPct: rem5h, usedPct: Math.round((100 - rem5h) * 100) / 100 },
          { windowKind: 'weekly', remainingPct: remWeek, usedPct: Math.round((100 - remWeek) * 100) / 100 }
        ]
      }
    ]
  };
}

function writeJsonl(filePath, objs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, objs.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
}

test('appendTurnQuotaLog preserves distinct segmentId entries for same promptIndex and dedupes exact segmentId', (t) => {
  const { server, pluginDir } = makeServerWithPaths(t, 'seg');
  const convId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const now = Date.now();

  const ok1 = server.appendTurnQuotaLog({
    convId, promptIndex: 8, segmentId: `${convId}:p8:1`, phase: 'main',
    delta5h: 6.9, deltaWeek: 1.7, deltaTokens: 309110, deltaMainTokens: 309110, deltaSubagentTokens: 0,
    model: 'Gemini Carbon (Medium)', at: now, source: 'sidecar'
  });
  const okDup = server.appendTurnQuotaLog({
    convId, promptIndex: 8, segmentId: `${convId}:p8:1`, phase: 'main',
    delta5h: 6.9, deltaWeek: 1.7, deltaTokens: 309110, deltaMainTokens: 309110, deltaSubagentTokens: 0,
    model: 'Gemini Carbon (Medium)', at: now + 2000, source: 'sidecar'
  });
  const ok2 = server.appendTurnQuotaLog({
    convId, promptIndex: 8, segmentId: `${convId}:p8:2`, phase: 'followup',
    delta5h: 7.3, deltaWeek: 1.8, deltaTokens: 50000, deltaMainTokens: 50000, deltaSubagentTokens: 0,
    model: 'Gemini Carbon (Medium)', at: now + 4000, source: 'sidecar'
  });

  assert.equal(ok1, true);
  assert.equal(okDup, false);
  assert.equal(ok2, true);

  const list = JSON.parse(fs.readFileSync(path.join(pluginDir, 'prompt_quota_log.json'), 'utf8'));
  assert.equal(list.length, 2);
  assert.equal(list[0].phase, 'main');
  assert.equal(list[1].phase, 'followup');
});

test('syncTurnQuotaTracking waits for active subagents, records main+subagent deltas, and logs follow-up wakeups', async (t) => {
  const { server, pluginDir } = makeServerWithPaths(t, 'track');
  const mainId = '11111111-1111-4111-8111-111111111111';
  const subId = '22222222-2222-4222-8222-222222222222';
  const peerId = '33333333-3333-4333-8333-333333333333';

  const now = Date.now();
  const mainEntry = {
    id: mainId, isSubagent: false, promptCount: 2, totalTokens: 100000,
    spawnedSubagentIds: [subId], modelLabel: 'Gemini Carbon (High)',
    lastStepType: 'PLANNER_RESPONSE', lastStepStatus: 'RUNNING', lastStepHasToolCalls: true,
    lastStepMs: now, lastActiveMs: now
  };
  const subEntry = {
    id: subId, isSubagent: true, parentConvId: mainId, promptCount: 0, totalTokens: 0,
    lastStepType: 'PLANNER_RESPONSE', lastStepStatus: 'RUNNING', lastStepHasToolCalls: true,
    lastStepMs: now, lastActiveMs: now
  };
  const peerEntry = {
    id: peerId, isSubagent: false, promptCount: 1, totalTokens: 1000,
    spawnedSubagentIds: [], modelLabel: 'Gemini Helium (Medium)',
    lastStepType: 'PLANNER_RESPONSE', lastStepStatus: 'RUNNING', lastStepHasToolCalls: true,
    lastStepMs: now, lastActiveMs: now
  };
  server.convCache.set(mainId, mainEntry);
  server.convCache.set(subId, subEntry);
  server.convCache.set(peerId, peerEntry);

  // Start turn with concurrent peer
  setQuota(server, 90.0, 50.0);
  await server.syncTurnQuotaTracking();
  assert.ok(server.turnBaselines[mainId], 'Baseline should be created while main is running');
  assert.equal(server.turnBaselines[mainId].maxConcurrentConvs, 2);

  // Main finishes its reply, peer finishes, subagent is STILL running -> must NOT close main baseline yet!
  mainEntry.totalTokens = 750000;
  mainEntry.lastStepStatus = 'DONE';
  mainEntry.lastStepHasToolCalls = false;
  mainEntry.lastStepIsCompletedReply = true;
  peerEntry.lastStepStatus = 'DONE';
  peerEntry.lastStepHasToolCalls = false;
  peerEntry.lastStepIsCompletedReply = true;
  subEntry.totalTokens = 1200000;
  setQuota(server, 82.0, 47.0);
  await server.syncTurnQuotaTracking();
  assert.ok(server.turnBaselines[mainId], 'Baseline MUST stay open while subagent is still running');
  const midLogs = fs.existsSync(path.join(pluginDir, 'prompt_quota_log.json'))
    ? JSON.parse(fs.readFileSync(path.join(pluginDir, 'prompt_quota_log.json'), 'utf8'))
    : [];
  assert.equal(midLogs.filter((r) => r.convId === mainId).length, 0, 'Main conversation must not be logged while subagent is still running');

  // Subagent completes -> NOW close segment with main + subagent delta!
  subEntry.totalTokens = 3000000;
  subEntry.lastStepStatus = 'DONE';
  subEntry.lastStepHasToolCalls = false;
  subEntry.lastStepIsCompletedReply = true;
  setQuota(server, 70.0, 42.0);
  await server.syncTurnQuotaTracking();
  assert.equal(server.turnBaselines[mainId], undefined, 'Baseline closes once main and all children are idle');

  let log = JSON.parse(fs.readFileSync(path.join(pluginDir, 'prompt_quota_log.json'), 'utf8')).filter((r) => r.convId === mainId);
  assert.equal(log.length, 1);
  assert.equal(log[0].deltaMainTokens, 650000);
  assert.equal(log[0].deltaSubagentTokens, 3000000);
  assert.equal(log[0].deltaTokens, 3650000);
  assert.equal(log[0].delta5h, 20);
  assert.equal(log[0].deltaWeek, 8);
  assert.equal(log[0].hadActiveChildren, true);
  assert.equal(log[0].concurrentActiveConvs, 2);

  // Same promptIndex wakes up again (e.g. schedule timer / subagent reply) -> MUST record a followup segment!
  mainEntry.lastStepStatus = 'RUNNING';
  mainEntry.lastStepHasToolCalls = true;
  mainEntry.lastStepIsCompletedReply = false;
  mainEntry.lastStepMs = Date.now();
  setQuota(server, 70.0, 42.0);
  await server.syncTurnQuotaTracking();
  assert.equal(server.turnBaselines[mainId].phase, 'followup');

  mainEntry.totalTokens = 1000000;
  mainEntry.lastStepStatus = 'DONE';
  mainEntry.lastStepHasToolCalls = false;
  mainEntry.lastStepIsCompletedReply = true;
  setQuota(server, 65.0, 40.5);
  await server.syncTurnQuotaTracking();

  log = JSON.parse(fs.readFileSync(path.join(pluginDir, 'prompt_quota_log.json'), 'utf8')).filter((r) => r.convId === mainId);
  assert.equal(log.length, 2, 'Follow-up segment on same promptIndex must not be dropped');
  assert.equal(log[1].phase, 'followup');
  assert.equal(log[1].deltaMainTokens, 250000);
  assert.equal(log[1].deltaSubagentTokens, 0);
  assert.equal(log[1].deltaWeek, 1.5);
});

test('computePromptTokenBreakdown attributes repeated steps, checkpoints, and spawned subagents accurately', (t) => {
  const { server, brainDir } = makeServerWithPaths(t, 'breakdown');
  const mainId = '44444444-4444-4444-8444-444444444444';
  const subId = '55555555-5555-4555-8555-555555555555';

  writeJsonl(path.join(brainDir, mainId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-12T18:40:00Z', content: '<USER_REQUEST>P1</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-12T18:40:05Z', input_tokens: 100, cache_read_tokens: 900, output_tokens: 50 },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-12T18:40:08Z', input_tokens: 100, cache_read_tokens: 900, output_tokens: 150 },
    { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-12T18:42:00Z', content: '<USER_REQUEST>P2</USER_REQUEST>' },
    { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-12T18:42:05Z', input_tokens: 200, cache_read_tokens: 1000, output_tokens: 300 },
    { step_index: 4, type: 'GENERIC', created_at: '2026-12-12T18:42:10Z', content: `spawned conversationId: ${subId}` },
    { step_index: 5, type: 'USER_INPUT', created_at: '2026-12-12T18:50:00Z', content: '<USER_REQUEST>/compact</USER_REQUEST>' },
    { step_index: 6, type: 'CHECKPOINT', created_at: '2026-12-12T18:50:05Z', input_tokens: 300000, cache_read_tokens: 0, output_tokens: 4000 }
  ]);
  fs.mkdirSync(path.join(brainDir, mainId, '.system_generated', 'subagents'), { recursive: true });
  fs.writeFileSync(
    path.join(brainDir, mainId, '.system_generated', 'subagents', `${subId}.json`),
    JSON.stringify({ conversationId: subId, spawnStepIndex: 4 }),
    'utf8'
  );
  writeJsonl(path.join(brainDir, subId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: '2026-12-12T18:42:10Z', content: `<SYSTEM_MESSAGE>sender=${mainId}</SYSTEM_MESSAGE>` },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-12T18:42:15Z', input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 1000 }
  ]);

  const entry = { id: mainId, isSubagent: false, spawnedSubagentIds: [subId] };
  const map = server.computePromptTokenBreakdown(entry);
  assert.equal(map.get(1).mainTokens, 1150, 'Repeated step_index must not double-count');
  assert.equal(map.get(2).mainTokens, 1500);
  assert.equal(map.get(2).subagentTokens, 16000);
  assert.equal(map.get(2).subagentCount, 1);
  assert.equal(map.get(3).mainTokens, 304000, 'CHECKPOINT tokens must be counted under /compact prompt');
  assert.equal(map.get(3).checkpointTokens, 304000);
});

test('dedupeLegacyTurnLogs removes overlapping HUD logs while preserving distant follow-ups', (t) => {
  const { server } = makeServerWithPaths(t, 'dedupe');
  const t0 = Date.parse('2026-12-12T18:49:00Z');
  const spans = [
    { index: 3, startMs: t0, endMs: t0 + 4 * 60 * 60 * 1000 }
  ];
  const rawLogs = [
    { convId: 'c1', promptIndex: 3, delta5h: 24.3, deltaWeek: 5.6, deltaTokens: 500000, at: t0 + 60_000, source: 'sidecar' },
    // Duplicate legacy HUD log 2.8 min later -> MUST drop
    { convId: 'c1', delta5h: 43.6, deltaWeek: 10.7, deltaTokens: 1250000, at: t0 + 230_000 },
    // Distant legacy HUD log 2h later -> KEEP (old sidecar missed followup)
    { convId: 'c1', delta5h: 10.0, deltaWeek: 2.5, deltaTokens: 900000, at: t0 + 2 * 60 * 60 * 1000 }
  ];
  const deduped = server.dedupeLegacyTurnLogs(rawLogs, spans);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].source, 'sidecar');
  assert.equal(deduped[1].deltaWeek, 2.5);

  // When a sidecar log has the new segmentId format, drop ALL legacy HUD logs in that prompt
  rawLogs[0].segmentId = 'c1:p3:1';
  const dedupedNew = server.dedupeLegacyTurnLogs(rawLogs, spans);
  assert.equal(dedupedNew.length, 1);
  assert.equal(dedupedNew[0].segmentId, 'c1:p3:1');
});

test('swarm_wait parked GENERIC step is not treated as thinking and does not hold parent baseline open', async (t) => {
  const { server, pluginDir } = makeServerWithPaths(t, 'swarm-wait');
  const mainId = '66666666-6666-4666-8666-666666666666';
  const workerId = '77777777-7777-4777-8777-777777777777';
  const now = Date.now();
  const isoNow = new Date(now).toISOString();

  const makeEntry = (id, isSubagent) => ({
    id,
    isSubagent,
    parentConvId: isSubagent ? mainId : '',
    spawnedSubagentIds: isSubagent ? [] : [workerId],
    promptCount: isSubagent ? 0 : 1,
    promptsSinceLastCompact: 0,
    compactCount: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalOutputTokens: 0,
    totalTokens: 0,
    compactTriggerTokens: [],
    prompts: [],
    assistantReplies: [],
    mentionedCommits: [],
    dailyUsage: {},
    lastStepType: '',
    lastStepStatus: '',
    lastStepHasToolCalls: false,
    lastStepIsCompletedReply: false,
    lastStepIsParkedWait: false,
    lastPlannerCalledSwarmWait: false,
    lastStepWaitKind: '',
    lastStepWaitDelayMs: 0,
    lastStepWaitToolName: '',
    lastStepMs: now,
    lastActiveMs: now,
    mtimeMs: now
  });

  const mainEntry = makeEntry(mainId, false);
  const workerEntry = makeEntry(workerId, true);
  server.convCache.set(mainId, mainEntry);
  server.convCache.set(workerId, workerEntry);

  // Worker calls swarm_wait -> GENERIC DONE "Created At: ...\nCompleted At: ...\nWaiting for a message that..."
  processTranscriptLine(workerEntry, JSON.stringify({
    step_index: 10,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: isoNow,
    tool_calls: [{ name: 'swarm_wait', args: { mentions_only: 'true', since: '12' } }]
  }), false);
  assert.equal(workerEntry.lastPlannerCalledSwarmWait, true);
  assert.equal(workerEntry.lastStepIsParkedWait, false);

  processTranscriptLine(workerEntry, JSON.stringify({
    step_index: 11,
    type: 'GENERIC',
    status: 'DONE',
    created_at: isoNow,
    content: 'Created At: 2026-12-27T14:00:00+08:00\nCompleted At: 2026-12-27T14:00:00+08:00\nWaiting for a message that calls on you by name, or on @all posted after #12.'
  }), false);
  assert.equal(workerEntry.lastStepType, 'GENERIC');
  assert.equal(workerEntry.lastStepIsParkedWait, true);
  assert.equal(isEntryThinking(workerEntry, now + 5000), false, 'Parked swarm_wait GENERIC must not be thinking');

  // Coordinator starts turn, then finishes reply while worker stays parked on swarm_wait
  mainEntry.lastStepType = 'PLANNER_RESPONSE';
  mainEntry.lastStepStatus = 'RUNNING';
  mainEntry.lastStepHasToolCalls = true;
  mainEntry.totalTokens = 10000;
  setQuota(server, 80.0, 40.0);
  await server.syncTurnQuotaTracking();
  assert.ok(server.turnBaselines[mainId], 'Main baseline opens while main is running');
  assert.equal(server.getSubagentTrackingSummary(mainEntry, now + 5000).activeChildCount, 0);
  assert.equal(server.resolveSubagentsState(mainEntry, now + 5000).activeSubagentCount, 0);

  mainEntry.totalTokens = 55000;
  mainEntry.lastStepStatus = 'DONE';
  mainEntry.lastStepHasToolCalls = false;
  mainEntry.lastStepIsCompletedReply = true;
  setQuota(server, 78.5, 39.5);
  await server.syncTurnQuotaTracking();
  assert.equal(server.turnBaselines[mainId], undefined, 'Main baseline must close even though worker ended on swarm_wait GENERIC');
  assert.equal(server.resolveSubagentsState(mainEntry, now + 5000).isThinking, false);

  const logs = JSON.parse(fs.readFileSync(path.join(pluginDir, 'prompt_quota_log.json'), 'utf8'));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].deltaTokens, 45000);

  // Worker wakes up via SYSTEM_MESSAGE -> clears parked wait and resumes active tracking
  processTranscriptLine(workerEntry, JSON.stringify({
    step_index: 12,
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    created_at: new Date(now + 10000).toISOString(),
    content: 'The following is a <SYSTEM_MESSAGE> waking the worker.'
  }), false);
  assert.equal(workerEntry.lastStepIsParkedWait, false);
  assert.equal(workerEntry.lastPlannerCalledSwarmWait, false);
  assert.equal(isEntryThinking(workerEntry, now + 15000), true, 'SYSTEM_MESSAGE wakeup must resume thinking');
  assert.equal(server.getSubagentTrackingSummary(mainEntry, now + 15000).activeChildCount, 1);
  assert.equal(server.resolveSubagentsState(mainEntry, now + 15000).activeSubagentCount, 1);

  // Also verify waking via PLANNER_RESPONSE RUNNING clears parked wait
  processTranscriptLine(workerEntry, JSON.stringify({
    step_index: 13,
    type: 'GENERIC',
    status: 'DONE',
    created_at: new Date(now + 16000).toISOString(),
    content: 'Waiting for a message that calls on you by name.'
  }), false);
  assert.equal(workerEntry.lastStepIsParkedWait, true);
  assert.equal(isEntryThinking(workerEntry, now + 17000), false);

  processTranscriptLine(workerEntry, JSON.stringify({
    step_index: 14,
    type: 'PLANNER_RESPONSE',
    status: 'RUNNING',
    created_at: new Date(now + 18000).toISOString()
  }), false);
  assert.equal(workerEntry.lastStepIsParkedWait, false);
  assert.equal(isEntryThinking(workerEntry, now + 19000), true, 'PLANNER_RESPONSE RUNNING must clear parked wait');

  // Regular (non-swarm_wait) GENERIC step within 180s still counts as thinking (no regression)
  processTranscriptLine(workerEntry, JSON.stringify({
    step_index: 15,
    type: 'GENERIC',
    status: 'DONE',
    created_at: new Date(now + 20000).toISOString(),
    content: 'Created At: 2026-12-27T14:00:20+08:00\nCompleted At: 2026-12-27T14:00:21+08:00\nCommand exited with code 0.'
  }), false);
  assert.equal(workerEntry.lastStepIsParkedWait, false);
  assert.equal(isEntryThinking(workerEntry, now + 25000), true, 'Regular GENERIC step within 180s must remain thinking');

  // Also test real "Waiting for any message posted after #..." variant on fast-path bypass
  processTranscriptLine(workerEntry, JSON.stringify({
    step_index: 16,
    type: 'GENERIC',
    status: 'DONE',
    created_at: new Date(now + 30000).toISOString(),
    content: 'Created At: 2026-12-27T14:00:30+08:00\nCompleted At: 2026-12-27T14:00:30+08:00\nWaiting for any message posted after #52.'
  }), false);
  assert.equal(workerEntry.lastStepIsParkedWait, true);
  assert.equal(isEntryThinking(workerEntry, now + 35000), false);
});

test('computeWindowDelta and syncTurnQuotaTracking handle mid-turn 5h quota resets accurately', async (t) => {
  const { server, pluginDir } = makeServerWithPaths(t, 'reset-delta');
  const historyPath = path.join(pluginDir, 'quota_history.json');
  const t0 = Date.parse('2026-12-27T06:04:06Z');
  const tPeak = Date.parse('2026-12-27T06:05:30Z');
  const tPost = Date.parse('2026-12-27T06:05:51Z');
  const tEnd = Date.parse('2026-12-27T06:09:11Z');
  const oldReset5h = Date.parse('2026-12-27T06:05:26Z');
  const newReset5h = Date.parse('2026-12-27T11:05:26Z');
  const resetWeek = Date.parse('2027-01-03T06:00:00Z');

  // Non-reset normal path (no history file needed)
  const norm = server.computeWindowDelta(27.6, 28.9, oldReset5h, oldReset5h, '5h', t0, tPeak);
  assert.deepEqual(norm, { delta: 1.3, resetOccurred: false });

  // Reset path with no history file -> fallback to afterUsed
  const fallback = server.computeWindowDelta(27.6, 2.8, oldReset5h, newReset5h, '5h', t0, tEnd);
  assert.deepEqual(fallback, { delta: 2.8, resetOccurred: true });

  // Reset path with pre-reset peak in quota_history.json -> (28.9 - 27.6) + 2.8 = 4.1
  fs.writeFileSync(historyPath, JSON.stringify({
    version: 1,
    pools: {
      gemini: {
        label: 'Gemini Models',
        points: [
          [t0 + 42000, 72.2, 92.9, oldReset5h, resetWeek],
          [tPeak, 71.1, 92.9, oldReset5h, resetWeek],
          [tPost, 99.0, 92.9, newReset5h, resetWeek],
          [tEnd, 97.2, 92.7, newReset5h, resetWeek]
        ]
      }
    }
  }), 'utf8');
  const withHist = server.computeWindowDelta(27.6, 2.8, oldReset5h, newReset5h, '5h', t0, tEnd);
  assert.deepEqual(withHist, { delta: 4.1, resetOccurred: true });

  // Verify end-to-end syncTurnQuotaTracking records reset5hOccurred only on reset window
  const convId = '88888888-8888-4888-8888-888888888888';
  const entry = {
    id: convId, isSubagent: false, promptCount: 5, totalTokens: 100000,
    spawnedSubagentIds: [], modelLabel: 'Gemini Carbon (High)',
    lastStepType: 'PLANNER_RESPONSE', lastStepStatus: 'RUNNING', lastStepHasToolCalls: true,
    lastStepMs: Date.now(), lastActiveMs: Date.now()
  };
  server.convCache.set(convId, entry);
  const nowStart = Date.now();
  server.cachedQuota = {
    source: 'quota_summary',
    fetchedAtMs: nowStart,
    groups: [{
      key: 'gemini',
      label: 'Gemini Models',
      buckets: [
        { windowKind: '5h', remainingPct: 72.4, usedPct: 27.6, resetMs: oldReset5h },
        { windowKind: 'weekly', remainingPct: 92.9, usedPct: 7.1, resetMs: resetWeek }
      ]
    }]
  };
  await server.syncTurnQuotaTracking();
  assert.equal(server.turnBaselines[convId].reset5hMs, oldReset5h);
  assert.equal(server.turnBaselines[convId].resetWeekMs, resetWeek);
  // Adjust startedAt to match historical window sample timestamps for deterministic check
  server.turnBaselines[convId].startedAt = t0;
  // Append a peak point inside [t0, Date.now()] so syncTurnQuotaTracking picks it up
  entry.totalTokens = 300000;
  entry.lastStepStatus = 'DONE';
  entry.lastStepHasToolCalls = false;
  entry.lastStepIsCompletedReply = true;
  server.cachedQuota = {
    source: 'quota_summary',
    fetchedAtMs: Date.now(),
    groups: [{
      key: 'gemini',
      label: 'Gemini Models',
      buckets: [
        { windowKind: '5h', remainingPct: 97.2, usedPct: 2.8, resetMs: newReset5h },
        { windowKind: 'weekly', remainingPct: 92.7, usedPct: 7.3, resetMs: resetWeek }
      ]
    }]
  };
  await server.syncTurnQuotaTracking();

  const logs = JSON.parse(fs.readFileSync(path.join(pluginDir, 'prompt_quota_log.json'), 'utf8'));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].delta5h, 4.1);
  assert.equal(logs[0].deltaWeek, 0.2);
  assert.equal(logs[0].reset5hOccurred, true);
  assert.equal(logs[0].resetWeekOccurred, undefined);
});

test('computePromptTokenBreakdown buckets persistent swarm worker steps by created_at across prompts', (t) => {
  const { server, brainDir } = makeServerWithPaths(t, 'bucket-ts');
  const mainId = '99999999-9999-4999-8999-999999999999';
  const workerId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  writeJsonl(path.join(brainDir, mainId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-27T05:40:00Z', content: '<USER_REQUEST>P1</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-27T05:40:10Z', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100 },
    { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-27T05:45:00Z', content: '<USER_REQUEST>P2</USER_REQUEST>' },
    { step_index: 3, type: 'GENERIC', created_at: '2026-12-27T05:45:10Z', content: `Created the following subagent conversationId: ${workerId}` },
    { step_index: 4, type: 'USER_INPUT', created_at: '2026-12-27T05:55:00Z', content: '<USER_REQUEST>P3</USER_REQUEST>' },
    { step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-12-27T05:55:10Z', input_tokens: 2000, cache_read_tokens: 0, output_tokens: 200 }
  ]);
  writeJsonl(path.join(brainDir, workerId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: '2026-12-27T05:45:11Z', content: `<SYSTEM_MESSAGE>sender=${mainId}</SYSTEM_MESSAGE>` },
    // Step during P2
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-27T05:46:00Z', input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 500 },
    // Repeated step_index 1 with updated output_tokens (must NOT double count)
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-27T05:46:05Z', input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 1000 },
    // Step lacking created_at -> must fall back to spawnStepIndex (P2)
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 300, cache_read_tokens: 0, output_tokens: 100 },
    // Step after wakeup during P3 -> must attribute to P3, NOT P2!
    { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-27T05:58:00Z', input_tokens: 8000, cache_read_tokens: 20000, output_tokens: 2000 }
  ]);

  const entry = { id: mainId, isSubagent: false, spawnedSubagentIds: [workerId] };
  const map = server.computePromptTokenBreakdown(entry);
  assert.equal(map.get(1).subagentTokens, 0);
  assert.equal(map.get(1).subagentCount, 0);
  assert.equal(map.get(2).subagentTokens, 16400, 'P2 should receive step 1 (16000) + timestamp-less step 2 fallback (400)');
  assert.equal(map.get(2).subagentCount, 1);
  assert.equal(map.get(3).subagentTokens, 30000, 'P3 should receive woken worker step 3 (30000)');
  assert.equal(map.get(3).subagentCount, 1);
});

test('preload_hud.js clears stale completion bubble on new task start and handles reset-aware delta', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'hud', 'preload_hud.js'), 'utf8');
  // Verify bubbleStage === 3 is cleared on !hud.wasThinking && thinking transition
  assert.match(
    src,
    /if\s*\(!hud\.wasThinking\s*&&\s*thinking\)\s*\{[\s\S]{0,260}?if\s*\(hud\.bubbleStage\s*===\s*3\)\s*\{[\s\S]{0,180}?clearTurnBubbleTimer\(\);[\s\S]{0,80}?hud\.bubbleStage\s*=\s*0;[\s\S]{0,80}?hud\.turnSummary\s*=\s*null;[\s\S]{0,80}?renderThoughtBubbleContent\(false\);/
  );
  // Verify reset5hMs / resetWeekMs stored on turnBaseline and used for reset fallback
  assert.match(src, /reset5hMs:\s*readBucketResetMs\(fiveH\)/);
  assert.match(src, /resetWeekMs:\s*readBucketResetMs\(weekly\)/);
  assert.match(src, /after5ResetMs\s*>\s*\(base\.reset5hMs\s*\|\|\s*0\)\s*\+\s*60000/);
});
