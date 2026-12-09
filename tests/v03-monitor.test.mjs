/**
 * AC v0.3.0 Regression Test Suite (Zero external deps — runs with `node --test`).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { once } from 'node:events';
import vm from 'node:vm';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildSandboxPolicy,
  CodexAppServerClient,
  normalizeRateLimitsPayload,
} from '../plugins/ac/runtime/lib/codex-app-server.mjs';
import { DispatchController } from '../plugins/ac/runtime/lib/dispatch-controller.mjs';
import {
  computeEstimatedProgress,
  evaluateSessionHealth,
  MonitorStore,
  parseUnifiedDiffFiles,
} from '../plugins/ac/runtime/lib/monitor-store.mjs';
import { parseClaudeJsonOutput } from '../plugins/ac/runtime/lib/runners.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', 'plugins', 'ac');

function tempFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-monitor-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const uiHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'runtime', 'ui', 'monitor-app.html'), 'utf8');
const uiScript = uiHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];

function createMockAppServerSpawn({ omitThreadMetadata = false, quotaError = false } = {}) {
  const calls = [];
  const spawnFn = () => {
    const proc = new EventEmitter();
    proc.pid = 42424;
    proc.killed = false;
    proc.exitCode = null;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {
      proc.killed = true;
      proc.exitCode = 0;
      proc.emit('exit', 0, null);
    };

    const send = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        calls.push(msg);

        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-mock/0.173.0' } });
        } else if (msg.method === 'config/read') {
          send({ jsonrpc: '2.0', id: msg.id, result: { config: { model: 'gpt-5.4-custom', model_provider: 'custom-proxy', model_reasoning_effort: 'high' } } });
        } else if (msg.method === 'model/list') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              data: [
                { id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
              ],
              nextCursor: null,
            },
          });
        } else if (msg.method === 'account/rateLimits/read') {
          if (quotaError) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Requires a ChatGPT account' } });
            continue;
          }
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              ordinaryUsageAllowed: true,
              rateLimitResetCredits: [{ id: 'rc1', status: 'available' }],
              rateLimits: {
                planType: 'pro',
                primary: { usedPercent: 25, resetsAt: Math.floor(Date.now() / 1000) + 3600, windowDurationMins: 300 },
                secondary: { usedPercent: 40, resetsAt: Math.floor(Date.now() / 1000) + 86400, windowDurationMins: 10080 },
              },
            },
          });
        } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
          const tid = msg.params?.threadId || 'thr_mock_001';
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              thread: { id: tid },
              ...(omitThreadMetadata ? {} : {
                model: msg.params?.model || 'gpt-5.4-custom',
                modelProvider: 'custom-proxy',
                reasoningEffort: 'high',
              }),
              sandbox: 'workspace-write',
              approvalPolicy: 'never',
            },
          });
        } else if (msg.method === 'thread/fork') {
          send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_fork' } } });
        } else if (msg.method === 'thread/compact/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'turn/start') {
          const threadId = msg.params.threadId;
          const turnId = 'turn_mock_001';
          send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });

          setImmediate(() => {
            send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
            send({
              jsonrpc: '2.0',
              method: 'turn/plan/updated',
              params: {
                threadId,
                turnId,
                explanation: 'Updating form focus and running tests.',
                plan: [
                  { step: 'Edit form', status: 'completed' },
                  { step: 'Run tests', status: 'inProgress' },
                ],
              },
            });
            send({
              jsonrpc: '2.0',
              method: 'item/started',
              params: {
                threadId,
                turnId,
                startedAtMs: Date.now(),
                item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
              },
            });
            send({
              jsonrpc: '2.0',
              method: 'item/commandExecution/outputDelta',
              params: { threadId, turnId, itemId: 'cmd-1', delta: 'PASS tests/login.spec.ts\n' },
            });
            // Send a destructive command approval -> client MUST auto-decline!
            send({
              jsonrpc: '2.0',
              id: 'srv-destructive-1',
              method: 'item/commandExecution/requestApproval',
              params: { threadId, turnId, itemId: 'cmd-bad', startedAtMs: Date.now(), command: 'rm -rf /', reason: 'test guard' },
            });
            // Send a safe approval that waits for client response
            send({
              jsonrpc: '2.0',
              id: 'srv-approve-2',
              method: 'item/commandExecution/requestApproval',
              params: { threadId, turnId, itemId: 'cmd-2', startedAtMs: Date.now(), command: 'npm run build', reason: 'verify build' },
            });
          });
        } else if (msg.method === 'turn/steer') {
          send({ jsonrpc: '2.0', id: msg.id, result: { turnId: msg.params.expectedTurnId } });
        } else if (msg.id === 'srv-approve-2' && msg.result) {
          // Approval received -> emit diff, tokenUsage, agentMessage, and complete!
          const threadId = 'thr_mock_001';
          const turnId = 'turn_mock_001';
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              threadId,
              turnId,
              completedAtMs: Date.now(),
              item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0, durationMs: 320, aggregatedOutput: 'PASS' },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'turn/diff/updated',
            params: {
              threadId,
              turnId,
              diff: 'diff --git a/src/login.ts b/src/login.ts\n--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1,2 +1,3 @@\n export const a = 1;\n+export const focusRing = true;\n',
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              threadId,
              turnId,
              tokenUsage: {
                modelContextWindow: 258000,
                last: { inputTokens: 30000, cachedInputTokens: 27000, outputTokens: 1200, reasoningOutputTokens: 400, totalTokens: 31200 },
                total: { inputTokens: 30000, cachedInputTokens: 27000, outputTokens: 1200, reasoningOutputTokens: 400, totalTokens: 31200 },
              },
            },
          });
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm1', delta: 'Done! All tests pass.' } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
        }
      }
    });

    return proc;
  };
  return { spawnFn, calls };
}

test('Monitor UI HTML inline script compiles cleanly and is under 10 MiB', () => {
  assert.ok(Buffer.byteLength(uiHtml, 'utf8') < 10 * 1024 * 1024);
  assert.ok(uiScript, 'Missing inline script');
  new vm.Script(uiScript);
  assert.doesNotMatch(uiScript, /\b(?:confirm|alert|prompt)\s*\(/);
  assert.doesNotMatch(uiHtml, /--font-sans:\s*var\(--font-sans/);
  assert.match(uiScript, /2026-01-26/);
  assert.match(uiScript, /pollInFlight/);
  assert.match(uiScript, /setTimeout\(schedulePoll, 900\)/);
  assert.doesNotMatch(uiScript, /\.onclick\s*=/);
  for (const container of ['app-shell', 'stage-inner', 'sidebar-list', 'pop-quota', 'pop-more', 'modal-settings', 'modal-dispatch']) {
    assert.ok(uiScript.includes("$('" + container + "').addEventListener('click',"));
  }
});

test('Sandbox policy & RateLimits normalization match Codex v2 schema', () => {
  assert.deepEqual(buildSandboxPolicy('read-only', '/repo'), { type: 'readOnly', networkAccess: false });
  assert.deepEqual(buildSandboxPolicy('workspace-write', '/repo'), { type: 'workspaceWrite', writableRoots: ['/repo'], networkAccess: false });
  assert.deepEqual(buildSandboxPolicy('danger-full-access', '/repo'), { type: 'dangerFullAccess' });

  const rl = normalizeRateLimitsPayload({
    rateLimits: { planType: 'pro', primary: { usedPercent: 30, resetsAt: 2000000000 } },
    rateLimitResetCredits: [{ status: 'available' }, { status: 'consumed' }],
  });
  assert.equal(rl.available, true);
  assert.equal(rl.primary.remainingPercent, 70);
  assert.equal(rl.resetCreditsCount, 1);
});

test('Diff parser, smart progress estimator, and 3-trigger session health check', () => {
  const diff = `diff --git a/foo.js b/foo.js\nnew file mode 100644\n--- /dev/null\n+++ b/foo.js\n@@ -0,0 +1,2 @@\n+const x = 1;\n+const y = 2;\n`;
  const files = parseUnifiedDiffFiles(diff);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'foo.js');
  assert.equal(files[0].kind, 'add');
  assert.equal(files[0].additions, 2);

  const p1 = computeEstimatedProgress({ status: 'running', phase: 'thinking', startedAt: new Date().toISOString(), steps: [], diffFiles: [] });
  const p2 = computeEstimatedProgress({ status: 'running', phase: 'executing', estimatedProgress: p1, startedAt: new Date().toISOString(), steps: [{ type: 'command', status: 'completed' }], diffFiles: [{ path: 'a.js' }] });
  assert.ok(p2 >= p1 && p2 < 100);
  assert.equal(computeEstimatedProgress({ status: 'completed', phase: 'completed' }), 100);

  const hShift = evaluateSessionHealth({
    updatedAt: new Date().toISOString(),
    tokenUsage: { lastInputTokens: 170000, modelContextWindow: 258000, compactions: 4, cacheHitRate: 0.4 },
  });
  assert.equal(hShift.level, 'shift');
  assert.ok(hShift.reasons.length >= 2);
});

test('CodexAppServerClient + DispatchController full streaming lifecycle, auto-guard, approval, steer, and inline diff rework', async (t) => {
  const tmpData = tempFixture(t);
  const tmpWork = tempFixture(t);
  const { spawnFn, calls } = createMockAppServerSpawn();

  const client = new CodexAppServerClient({ codexBin: '/mock/codex', spawnFn });
  t.after(() => client.close());
  const store = new MonitorStore(tmpData);
  const ctrl = new DispatchController({ dataDir: tmpData, codexClient: client, store });

  // 1. Quota & Models
  const quota = await ctrl.getQuota();
  assert.equal(quota.available, true);
  assert.equal(quota.primary.remainingPercent, 75);
  const models = await ctrl.getModels();
  assert.equal(models.defaultModel, 'gpt-5.4-custom');

  // 2. Dispatch in background so we can test approval + mid-turn steer
  const started = await ctrl.dispatch({
    cwd: tmpWork,
    prompt: 'Add keyboard focus ring to login form',
    executor: 'codex',
    speed: 'fast',
    background: true,
    clientRequestId: 'req-idem-1',
  });
  assert.equal(started.ok, true);
  assert.ok(started.runId.startsWith('run-'));

  // Verify config.toml inheritance: turn/start MUST NOT override effort, and run reflects thread/start metadata!
  const turnStartCall = calls.find((c) => c.method === 'turn/start');
  assert.equal(turnStartCall?.params?.effort, undefined);
  const startedRun = store.getRun(started.runId);
  assert.equal(startedRun.model, 'gpt-5.4-custom');
  assert.equal(startedRun.effort, 'high');
  assert.equal(startedRun.modelProvider, 'custom-proxy');

  // Idempotency check
  const dup = await ctrl.dispatch({
    cwd: tmpWork,
    prompt: 'Add keyboard focus ring to login form',
    executor: 'codex',
    clientRequestId: 'req-idem-1',
  });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.runId, started.runId);

  // Wait for server approval request & auto-decline of `rm -rf /`
  await new Promise((r) => setTimeout(r, 80));
  const declinedMsg = calls.find((c) => c.id === 'srv-destructive-1');
  assert.equal(declinedMsg?.result?.decision, 'decline');

  const runMid = store.getRun(started.runId);
  assert.equal(runMid.status, 'waiting_user');
  assert.equal(runMid.pendingInteractions.length, 1);

  // Mid-turn steer
  const steered = await ctrl.steerOrContinue(started.runId, 'Also ensure Escape blurs modal.');
  assert.equal(steered.ok, true);
  assert.equal(steered.mode, 'steered');

  // Answer pending safe approval -> completes turn!
  const intId = runMid.pendingInteractions[0].interactionId;
  const ans = ctrl.answerInteraction(started.runId, intId, { decision: 'accept' });
  assert.equal(ans.ok, true);

  await new Promise((r) => setTimeout(r, 80));
  const doneRun = store.getRun(started.runId);
  assert.equal(doneRun.status, 'completed');
  assert.equal(doneRun.estimatedProgress, 100);
  assert.equal(doneRun.finalOutput, 'Done! All tests pass.');
  assert.equal(doneRun.diffFiles.length, 1);
  assert.equal(doneRun.diffFiles[0].path, 'src/login.ts');
  assert.equal(doneRun.tokenUsage.cacheHitRate, 0.9);

  // Inline diff review comment + telemetry check
  const cmt = store.addReviewComment(started.runId, { filePath: 'src/login.ts', line: 2, text: 'Rename to focusVisibleRing' });
  assert.ok(cmt.id);
  const tel = store.readTelemetry({ days: 7 });
  assert.equal(tel.totalCalls, 1);
  assert.equal(tel.successRate, 1);

});

test('MCP Server stdio handshake exposes AC Monitor + AC Terminal + v0.3.0 tools & resources', async (t) => {
  const tmpData = tempFixture(t);
  const workspace = tempFixture(t);
  const store = new MonitorStore(tmpData);
  const run = store.createRun({ cwd: workspace, prompt: 'Saved run for MCP tests' });
  store.completeRun(run.runId);
  const proc = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'runtime', 'mcp-server.mjs'), `--data-dir=${tmpData}`], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, AC_DEFAULT_CWD: workspace },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const childExit = once(proc, 'exit');

  const pending = new Map();
  let buf = '';
  proc.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 6000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    assert.equal(init.result.serverInfo.version, '0.3.0');

    const tools = await rpc(2, 'tools/list');
    const names = tools.result.tools.map((t) => t.name);
    for (const req of ['ac_open_panel', 'ac_open_terminal', 'ac_dispatch', 'ac_steer', 'ac_reply', 'ac_app_snapshot', 'ac_app_quota', 'ac_app_models', 'ac_app_settings', 'ac_app_action']) {
      assert.ok(names.includes(req), `Missing tool: ${req}`);
    }

    const resources = await rpc(3, 'resources/list');
    const uris = resources.result.resources.map((r) => r.uri);
    assert.ok(uris.includes('ui://ac/monitor.html'));
    assert.ok(uris.includes('ui://ac/workbench.html'));

    const htmlRes = await rpc(4, 'resources/read', { uri: 'ui://ac/monitor.html' });
    assert.equal(htmlRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(htmlRes.result.contents[0].text.includes('Antigravity × Codex'));

    const call = async (id, name, args = {}) => {
      const message = await rpc(id, 'tools/call', { name, arguments: args });
      assert.equal(message.error, undefined);
      return message.result;
    };
    const snap = await call(5, 'ac_app_snapshot');
    assert.equal(snap.structuredContent.unchanged, false);
    assert.equal(snap.structuredContent.settings.settingsVersion, 2);
    assert.ok(Object.hasOwn(snap.structuredContent, 'codexConfig'));

    const settings = await call(6, 'ac_app_settings', { patch: { theme: 'dark', settingsVersion: 1 } });
    assert.equal(settings.structuredContent.settings.theme, 'dark');
    assert.equal(settings.structuredContent.settings.settingsVersion, 2);
    const saved = await call(7, 'ac_app_settings');
    assert.deepEqual(saved.structuredContent, settings.structuredContent);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpData, 'monitor', 'settings.json'))).theme, 'dark');

    const text = '## Handoff\nFull summary from the monitor.';
    const handoff = await call(8, 'ac_app_action', { action: 'save_handoff', runId: run.runId, text });
    assert.equal(handoff.structuredContent.ok, true);
    assert.equal(path.dirname(handoff.structuredContent.path), path.join(workspace, '.ac', 'handoffs'));
    assert.equal(fs.readFileSync(handoff.structuredContent.path, 'utf8'), text);

    const noThread = await call(9, 'ac_app_action', { action: 'window_action', runId: run.runId, windowAction: 'compact' });
    assert.equal(noThread.isError, true);
    assert.match(noThread.structuredContent.error, /压缩上下文.*Codex 线程/);
    const emptyDispatch = await call(10, 'ac_app_action', { action: 'dispatch_quick', text: '   ' });
    assert.equal(emptyDispatch.isError, true);
    assert.match(emptyDispatch.structuredContent.error, /Prompt text cannot be empty/);
    const deleted = await call(11, 'ac_app_action', { action: 'delete_run', runId: run.runId });
    assert.equal(deleted.structuredContent.deleted, run.runId);
    const afterDelete = await call(12, 'ac_app_snapshot');
    assert.equal(afterDelete.structuredContent.runs.length, 0);
    const missing = await call(13, 'ac_app_action', { action: 'save_handoff', runId: run.runId, text });
    assert.equal(missing.isError, true);
  } finally {
    proc.kill('SIGTERM');
    await childExit;
  }
});

test('Monitor Markdown safely renders links, Math, tables, code, and block structure', () => {
  const helpers = uiScript.slice(uiScript.indexOf('  const esc ='), uiScript.indexOf('  function fmtTimeHHMM'));
  const { renderMarkdown, formatCommandDisplay, fmtDuration } = vm.runInNewContext(
    helpers + '\n({ renderMarkdown, formatCommandDisplay, fmtDuration })', {}, { timeout: 1000 },
  );
  const md = [
    '# Heading', '#### Detail', '',
    '[demo_script.py](/abs/path/demo_script.py) [source](/abs/path/file.py:44) [relative](./src/main.py:7)',
    '[external](https://example.com/path) [bad](javascript:alert(1)) [bad](data:text/html,hello)', '',
    '**bold** *italic* `code` ~~old~~ \\(1/n\\) and $x+y$', '',
    '- first', '* second', '', '1. one', '2. two', '', '> quote', '', '---', '',
    '| 算法 | 时间 |', '| :--- | ---: |', '| SGD | 52ms |', '',
    '```py', 'print("<script>")', '```', '<script>alert(1)</script>', '<img src=x onerror=alert(1)>',
  ].join('\n');
  const rendered = renderMarkdown(md);
  assert.match(rendered, /<h1>Heading<\/h1><h4>Detail<\/h4>/);
  assert.match(rendered, /data-open-file="\/abs\/path\/demo_script\.py">demo_script\.py<\/button>/);
  assert.match(rendered, /data-open-file="\/abs\/path\/file\.py" data-open-line="44">source:44<\/button>/);
  assert.match(rendered, /data-open-file="\.\/src\/main\.py" data-open-line="7"/);
  assert.match(rendered, /data-open-url="https:\/\/example\.com\/path"/);
  assert.match(rendered, /<strong>bold<\/strong> <em>italic<\/em> <code>code<\/code> <del>old<\/del>/);
  assert.match(rendered, /<span class="md-math">1\/n<\/span> and <span class="md-math">x\+y<\/span>/);
  assert.match(rendered, /<ul><li>first<\/li><li>second<\/li><\/ul><ol><li>one<\/li><li>two<\/li><\/ol><blockquote><p>quote<\/p><\/blockquote><hr>/);
  assert.match(rendered, /<table><thead><tr><th[^>]+>算法<\/th><th style="text-align:right">时间<\/th>/);
  assert.match(rendered, /<td style="text-align:right">52ms<\/td>/);
  assert.match(rendered, /<pre><code class="language-py">print\(&quot;&lt;script&gt;&quot;\)<\/code><\/pre>/);
  assert.match(rendered, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(rendered, /<(?:script|img)\b|data-open-(?:url|file)="(?:javascript|data):/);
  assert.doesNotMatch(renderMarkdown('[x](/abs/" onclick="bad)'), /" onclick="/);
  assert.equal(formatCommandDisplay("/opt/homebrew/bin/zsh -lc 'rg \"one two\" src/'"), 'rg "one two" src/');
  assert.equal(formatCommandDisplay('/bin/bash -lc "printf \\"%s\\" \\"\\$name\\""'), 'printf "%s" "$name"');
  assert.equal(formatCommandDisplay("/bin/sh -c 'echo '\\''hello'\\'''"), "echo 'hello'");
  assert.equal(formatCommandDisplay('npm test'), 'npm test');
  assert.equal(fmtDuration(52), '52ms');
  assert.equal(fmtDuration(0), '<1秒');
  assert.equal(fmtDuration(0, true), '0ms');
});

test('One-time migration and config/read fallback preserve inherited effort on new and resumed turns', async (t) => {
  const dataDir = tempFixture(t);
  const cwd = tempFixture(t);
  const settingsPath = path.join(dataDir, 'monitor', 'settings.json');
  fs.mkdirSync(path.dirname(settingsPath));
  fs.writeFileSync(settingsPath, JSON.stringify({
    codexEffort: 'auto', ephemeralThreads: true, theme: 'light', retainedPreference: true,
  }));
  const store = new MonitorStore(dataDir);
  const settings = JSON.parse(fs.readFileSync(settingsPath));
  assert.equal(settings.settingsVersion, 2);
  assert.equal(settings.codexEffort, 'inherit');
  assert.equal(settings.ephemeralThreads, false);
  assert.equal(settings.theme, 'light');
  assert.equal(settings.retainedPreference, true);
  store.updateSettings({ codexEffort: 'auto', ephemeralThreads: true, settingsVersion: 1 });
  const secondLoad = new MonitorStore(dataDir);
  assert.equal(secondLoad.getSettings().codexEffort, 'auto');
  assert.equal(secondLoad.getSettings().ephemeralThreads, true);
  assert.equal(secondLoad.getSettings().settingsVersion, 2);
  store.updateSettings({ codexEffort: 'inherit', ephemeralThreads: false });

  const { spawnFn, calls } = createMockAppServerSpawn({ omitThreadMetadata: true, quotaError: true });
  const client = new CodexAppServerClient({ codexBin: '/mock/codex', spawnFn });
  t.after(() => client.close());
  const controller = new DispatchController({ dataDir, codexClient: client, store });
  const original = await controller.dispatch({ cwd, executor: 'codex', prompt: 'First turn', background: true });
  assert.equal(original.ok, true);
  assert.equal(calls.find((c) => c.method === 'thread/start').params.ephemeral, false);
  assert.equal(Object.hasOwn(calls.find((c) => c.method === 'turn/start').params, 'effort'), false);
  assert.equal(store.getRun(original.runId).effort, 'high');
  assert.equal(store.getRun(original.runId).model, 'gpt-5.4-custom');
  assert.equal(store.getRun(original.runId).modelProvider, 'custom-proxy');

  const interaction = await new Promise((resolve) => {
    client.once('interaction:requested', resolve);
  });
  assert.ok(controller.answerInteraction(original.runId, interaction.interactionId, { decision: 'accept' }).ok);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.getRun(original.runId).status, 'completed');
  store.updateRun(original.runId, (r) => { r.effort = 'medium'; });
  const resumed = await controller.steerOrContinue(original.runId, 'Continue working');
  assert.equal(resumed.mode, 'continued');
  assert.equal(calls.find((c) => c.method === 'thread/resume').params.threadId, 'thr_mock_001');
  assert.equal(Object.hasOwn(calls.filter((c) => c.method === 'turn/start').at(-1).params, 'effort'), false);
  assert.equal(store.getRun(resumed.runId).effort, 'high');

  const quota = await controller.getQuota();
  assert.equal(quota.available, false);
  assert.equal(quota.customProvider, 'custom-proxy');
  assert.deepEqual(quota.codexConfig, { model: 'gpt-5.4-custom', modelProvider: 'custom-proxy', reasoningEffort: 'high' });
  assert.equal(calls.filter((c) => c.method === 'config/read').length, 1);
  await Promise.all([client.readConfigSummary({ force: true }), client.readConfigSummary({ force: true })]);
  assert.equal(calls.filter((c) => c.method === 'config/read').length, 2);
});

test('Commentary preserves the work phase through start, delta and completion', (t) => {
  const store = new MonitorStore(tempFixture(t));
  const { runId } = store.createRun({});
  const event = (method, params) => store.ingestCodexNotification(runId, method, params);
  event('turn/started', { turn: { id: 'turn' } });
  const commentary = { id: 'm1', type: 'agentMessage', phase: 'commentary' };
  event('item/started', { item: commentary });
  event('item/agentMessage/delta', { itemId: 'm1', delta: 'Checking...' });
  event('item/completed', { item: { ...commentary, text: 'Checking changes.' } });
  assert.equal(store.getRun(runId).agentMessagePhase, 'commentary');
  assert.equal(store.getRun(runId).phase, 'thinking');
  assert.ok(store.getRun(runId).estimatedProgress < 97);
  assert.equal(store.getRun(runId).finalOutput, '');
  event('item/started', { item: { id: 'm2', type: 'agentMessage', phase: 'final_answer' } });
  event('item/agentMessage/delta', { itemId: 'm2', delta: 'Finished.' });
  assert.equal(store.getRun(runId).estimatedProgress, 97);
  assert.equal(store.getRun(runId).streamText, 'Finished.');
});

test('Fork persists an independent run and window failures explain temporary sessions', async (t) => {
  const dataDir = tempFixture(t);
  const cwd = tempFixture(t);
  const { spawnFn, calls } = createMockAppServerSpawn();
  const client = new CodexAppServerClient({ codexBin: '/mock/codex', spawnFn });
  t.after(() => client.close());
  const store = new MonitorStore(dataDir);
  const controller = new DispatchController({ dataDir, store, codexClient: client });
  const run = store.createRun({ cwd, title: 'Original', threadId: 'persistent', model: 'gpt-5.4-custom', effort: 'high', modelProvider: 'custom-proxy' });
  store.completeRun(run.runId);
  const fork = await controller.handleWindowAction(run.runId, 'fork');
  const forked = new MonitorStore(dataDir).getRun(fork.runId);
  assert.deepEqual(fork, { ok: true, action: 'fork', threadId: 'thr_fork', runId: forked.runId });
  assert.equal(forked.title, '[分叉] Original');
  assert.equal(forked.threadId, 'thr_fork');
  assert.equal(forked.status, 'completed');
  for (const key of ['cwd', 'model', 'effort', 'modelProvider']) assert.equal(forked[key], run[key]);
  assert.equal((await controller.handleWindowAction(fork.runId, 'compact')).ok, true);
  assert.equal(calls.find((c) => c.method === 'thread/compact/start').params.threadId, 'thr_fork');

  for (const [action, method, label] of [['fork', 'forkThread', '分叉线程'], ['compact', 'compactThread', '压缩上下文']]) {
    client[method] = async () => { throw new Error('ephemeral thread has no rollout'); };
    const result = await controller.handleWindowAction(run.runId, action);
    assert.equal(result.ok, false);
    assert.match(result.error, new RegExp(label + '失败.*ephemeral thread.*关闭「临时会话」'));
  }
});

test('MCP App bridge negotiates the host protocol, reports resize, and degrades failed quotes', async () => {
  const outbound = [];
  const listeners = {};
  const host = { postMessage(message) { outbound.push(message); } };
  let onResize;
  let width = 320;
  const sandbox = {
    window: {
      parent: host,
      location: { search: '' },
      get innerWidth() { return width; },
      addEventListener(event, listener) { listeners[event] = listener; },
    },
    document: { documentElement: { getBoundingClientRect: () => ({ height: 450 }) } },
    ResizeObserver: class { constructor(callback) { onResize = callback; } observe() {} },
    URL, URLSearchParams, setTimeout, clearTimeout,
    navigator: { clipboard: { async writeText() { throw new Error('clipboard denied'); } } },
  };
  const bridgeStart = uiScript.indexOf('  class McpAppBridge');
  const bridgeEnd = uiScript.indexOf('  /* ==================== OFFLINE', bridgeStart);
  const bridge = vm.runInNewContext(uiScript.slice(bridgeStart, bridgeEnd) + 'new McpAppBridge()', sandbox);
  const receive = (message) => listeners.message({ source: host, data: { jsonrpc: '2.0', ...message } });
  const reply = (result) => receive({ id: outbound.at(-1).id, result });
  const events = [];
  bridge.onHostContext = (value) => events.push(value.theme);
  bridge.onToolInput = (value) => events.push(value.arguments.runId);
  bridge.onToolResult = (value) => events.push(value.structuredContent.runId);

  const connect = bridge.connect();
  assert.equal(outbound.at(-1).params.protocolVersion, '2026-01-26');
  reply({ hostCapabilities: { updateModelContext: {} }, hostContext: { theme: 'light' } });
  await connect;
  assert.equal(outbound.at(-1).method, 'ui/notifications/size-changed');
  onResize();
  assert.equal(outbound.filter((message) => message.method === 'ui/notifications/size-changed').length, 1);
  width = 310;
  onResize();
  assert.equal(outbound.at(-1).params.width, 310);
  receive({ method: 'ui/notifications/host-context-changed', params: { theme: 'dark' } });
  receive({ method: 'ui/notifications/tool-input', params: { arguments: { runId: 'from-input' } } });
  receive({ method: 'ui/notifications/tool-result', params: { structuredContent: { runId: 'from-result' } } });
  receive({ method: 'ping', id: 'host-ping' });
  assert.deepEqual(events, ['light', 'dark', 'from-input', 'from-result']);
  assert.equal(outbound.at(-1).id, 'host-ping');

  const quote = bridge.sendContextToChat('run-1', 'text');
  assert.equal(outbound.at(-1).method, 'ui/update-model-context');
  reply({ isError: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(outbound.at(-1).params.arguments.action, 'save_handoff');
  assert.equal(outbound.at(-1).params.arguments.runId, 'run-1');
  reply({ structuredContent: { ok: true, path: '/repo/.ac/handoffs/test.md' } });
  assert.match(await quote, /已保存交接文件.*\/repo\/.ac\/handoffs\/test\.md/);

  bridge.hostCapabilities = { message: {} };
  const send = bridge.sendContextToChat('run-1', 'text');
  assert.equal(outbound.at(-1).method, 'ui/message');
  reply({});
  assert.match(await send, /已发送到 Antigravity 对话/);

  const open = bridge.openFileInSidePane('/path/name #test.py', 44);
  assert.equal(outbound.at(-1).params.uri, 'file:///path/name%20%23test.py');
  assert.equal(outbound.at(-1).params.line, 44);
  reply({});
  assert.equal(await open, true);

  const error = bridge.callTool('ac_app_settings');
  reply({ isError: true, structuredContent: { error: '写入失败' } });
  await assert.rejects(error, /写入失败/);
  await assert.rejects(bridge.request('tools/call', { name: 'ac_app_snapshot' }, 5), /请求超时.*ac_app_snapshot/);
  assert.equal(bridge.pending.size, 0);
});

test('Review comments stay open after a failed rework and resolve only after submission', async (t) => {
  const store = new MonitorStore(tempFixture(t));
  const { runId } = store.createRun({ cwd: PLUGIN_ROOT });
  const comment = store.addReviewComment(runId, { filePath: 'example.js', line: 12, text: 'Update this line' });
  const controller = new DispatchController({ store, codexClient: {} });
  controller.steerOrContinue = async () => ({ ok: false, error: 'offline' });
  assert.equal((await controller.reworkFromReviewComments(runId)).ok, false);
  assert.equal(comment.resolved, false);
  let concurrent;
  controller.steerOrContinue = async (_, prompt) => {
    assert.match(prompt, /example\.js:12.*Update this line/);
    concurrent = store.addReviewComment(runId, { filePath: 'example.js', line: 13, text: 'New comment' });
    return { ok: true };
  };
  assert.equal((await controller.reworkFromReviewComments(runId)).ok, true);
  assert.equal(comment.resolved, true);
  assert.equal(concurrent.resolved, false);
});

test('dispatch_quick propagates explicit executor/strategy and keeps non-Codex runs clean of Codex effort/speed', async (t) => {
  const dataDir = tempFixture(t);
  const cwd = tempFixture(t);
  const binDir = tempFixture(t);
  const mockBin = path.join(binDir, 'mock-cli');
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'result', session_id: 'mock-claude-1', result: 'Mock ok' }));
`,
    { mode: 0o755 },
  );
  const prevClaude = process.env.AC_CLAUDE_BIN;
  const prevCodex = process.env.AC_CODEX_BIN;
  process.env.AC_CLAUDE_BIN = mockBin;
  process.env.AC_CODEX_BIN = mockBin;
  t.after(() => {
    if (prevClaude === undefined) delete process.env.AC_CLAUDE_BIN;
    else process.env.AC_CLAUDE_BIN = prevClaude;
    if (prevCodex === undefined) delete process.env.AC_CODEX_BIN;
    else process.env.AC_CODEX_BIN = prevCodex;
  });

  const store = new MonitorStore(dataDir);
  store.updateSettings({ preferredExecutor: 'codex', codexEffort: 'high', codexSpeed: 'fast' });
  const controller = new DispatchController({
    dataDir,
    store,
    promptsDir: path.join(PLUGIN_ROOT, 'prompts'),
    schemasDir: path.join(PLUGIN_ROOT, 'schemas'),
    codexClient: {},
  });

  const claudeRes = await controller.dispatch({
    cwd,
    prompt: 'Analyze module structure',
    executor: 'claude',
    sandbox: 'read-only',
    background: true,
    clientRequestId: 'req-claude-clean',
  });
  assert.equal(claudeRes.ok, true);
  const claudeRun = store.getRun(claudeRes.runId);
  assert.equal(claudeRun.executor, 'claude');
  assert.equal(claudeRun.effort, '');
  assert.equal(claudeRun.speed, 'inherit');

  const orchRes = await controller.dispatch({
    cwd,
    prompt: 'Refactor lock manager',
    executor: 'auto',
    strategy: 'dual-worktree-race',
    background: true,
    clientRequestId: 'req-orch-strategy',
  });
  assert.equal(orchRes.ok, true);
  assert.equal(orchRes.strategy, 'dual-worktree-race');
  const orchRun = store.getRun(orchRes.runId);
  assert.equal(orchRun.executor, 'orchestrate');
  assert.equal(orchRun.strategy, 'dual-worktree-race');

  await new Promise((r) => setTimeout(r, 80));
});

test('Plan A+ DemoBackend handles empty history and UI coalesces rapid executor switches without dropping clicks', async () => {
  assert.match(uiScript, /flushSettingsQueue/);
  assert.match(uiScript, /pendingSettingsPatch/);
  assert.match(uiScript, /setComposerModeForExecutor/);
  assert.match(uiScript, /exec-filter-bar/);
  assert.match(uiScript, /exec-context-banner/);
  assert.match(uiScript, /expandedPrompts/);

  // Verify DemoBackend dispatches cleanly even with empty initial runs and preserves executor/strategy
  const demoStart = uiScript.indexOf('  /* ==================== OFFLINE');
  const demoEnd = uiScript.indexOf('  /* ==================== APP STATE', demoStart);
  const DemoBackend = vm.runInNewContext(uiScript.slice(demoStart, demoEnd) + '\nDemoBackend', {
    URLSearchParams,
    location: { search: '?demo=1' },
  });
  const emptySnap = DemoBackend.callTool('ac_app_snapshot', {});
  assert.ok(emptySnap.runs.length >= 1);
  const res = DemoBackend.callTool('ac_app_action', {
    action: 'dispatch_quick',
    text: 'Test 3-way race dispatch',
    executor: 'auto',
    strategy: 'dual-worktree-race',
    worktree: true,
  });
  assert.equal(res.ok, true);
  const after = DemoBackend.callTool('ac_app_snapshot', { activeRunId: res.runId });
  assert.equal(after.activeRun.executor, 'orchestrate');
  assert.equal(after.activeRun.strategy, 'dual-worktree-race');
  assert.ok(after.activeRun.worktreePath);
  const bad = DemoBackend.callTool('ac_app_action', { action: 'dispatch_quick', text: '   ' });
  assert.equal(bad.ok, false);
});

test('Multi-engine quota tracks Claude proxy host & usage cleanly without leaking keys', async (t) => {
  const parsed = parseClaudeJsonOutput(JSON.stringify({
    session_id: 'claude-sess-42',
    result: 'Review complete.',
    total_cost_usd: 0.045,
    usage: { input_tokens: 1000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 1000, output_tokens: 500 },
    modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200000 } },
    is_error: false,
  }));
  assert.equal(parsed.sessionId, 'claude-sess-42');
  assert.equal(parsed.model, 'claude-sonnet-4-6');
  assert.equal(parsed.costUsd, 0.045);
  assert.equal(parsed.tokenUsage.totalTokens, 10500);
  assert.equal(parsed.tokenUsage.cacheHitRate, 0.8);

  const dataDir = tempFixture(t);
  const cfgDir = tempFixture(t);
  const claudeSettings = path.join(cfgDir, 'settings.json');
  fs.writeFileSync(claudeSettings, JSON.stringify({
    model: 'claude-opus-4-6',
    env: {
      ANTHROPIC_BASE_URL: 'https://proxy.example.com/v1?secret=should-not-leak',
      ANTHROPIC_AUTH_TOKEN: 'dummy-token-never-expose',
    },
  }));

  const store = new MonitorStore(dataDir);
  const r = store.createRun({ cwd: cfgDir, executor: 'claude', prompt: 'Check module' });
  store.completeRun(r.runId, {
    status: 'completed',
    output: 'Done',
    model: 'claude-sonnet-4-6',
    tokenUsage: parsed.tokenUsage,
    costUsd: 0.045,
  });

  const { spawnFn } = createMockAppServerSpawn();
  const client = new CodexAppServerClient({ codexBin: '/mock/codex', spawnFn });
  t.after(() => client.close());
  const controller = new DispatchController({ dataDir, store, codexClient: client });

  const claudeSummary = await controller.readClaudeQuotaSummary({ cwd: cfgDir, force: true, claudeSettingsPath: claudeSettings });
  assert.equal(claudeSummary.mode, 'custom-proxy');
  assert.equal(claudeSummary.providerHost, 'proxy.example.com');
  assert.equal(claudeSummary.model, 'claude-opus-4-6');
  assert.equal(claudeSummary.today.calls, 1);
  assert.equal(claudeSummary.today.tokens, 10500);
  assert.equal(claudeSummary.today.costUsd, 0.045);
  assert.equal(JSON.stringify(claudeSummary).includes('should-not-leak'), false);
  assert.equal(JSON.stringify(claudeSummary).includes('dummy-token-never-expose'), false);

  const quota = await controller.getQuota({ cwd: cfgDir, force: true });
  assert.equal(quota.available, true);
  assert.equal(quota.customProvider, 'custom-proxy');
  assert.ok(quota.claude);
  assert.equal(quota.claude.today.calls, 1);
});
