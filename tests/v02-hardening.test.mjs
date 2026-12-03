import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureDaemon } from '../src/daemon/lib/daemon-client.mjs';
import { applyWorktreeToMain, createIsolatedWorktree } from '../src/daemon/lib/git.mjs';
import { runAutoOrchestration } from '../src/daemon/lib/orchestrator.mjs';
import { startAcDaemonServer } from '../src/daemon/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '../plugins/ac');
const PROMPTS_DIR = path.join(PLUGIN_ROOT, 'prompts');
const SCHEMAS_DIR = path.join(PLUGIN_ROOT, 'schemas');

function tmpBase() {
  return fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
}

function httpGet(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    let len = buffer[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buffer.length) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buffer.length) break;
      len = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    if (pos + len > buffer.length) break;
    const payload = buffer.subarray(pos, pos + len).toString('utf8');
    if (opcode === 0x1) {
      try {
        frames.push(JSON.parse(payload));
      } catch {}
    }
    offset = pos + len;
  }
  return frames;
}

function readWsReplay(port, query) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      const key = crypto.randomBytes(16).toString('base64');
      sock.write(
        [
          `GET /ws?${query} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
    });
    let raw = Buffer.alloc(0);
    let headerDone = false;
    let body = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(decodeWsFrames(body));
    }, 600);

    sock.on('data', (chunk) => {
      if (!headerDone) {
        raw = Buffer.concat([raw, chunk]);
        const idx = raw.indexOf('\r\n\r\n');
        if (idx !== -1) {
          headerDone = true;
          body = raw.subarray(idx + 4);
        }
      } else {
        body = Buffer.concat([body, chunk]);
      }
      if (headerDone) {
        const frames = decodeWsFrames(body);
        if (frames.some((f) => f.type === 'replay_complete')) {
          clearTimeout(timer);
          sock.destroy();
          resolve(frames);
        }
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function createFixturePublicDir(baseDir) {
  const pub = path.join(baseDir, 'public');
  fs.mkdirSync(pub, { recursive: true });
  fs.writeFileSync(
    path.join(pub, 'index.html'),
    '<!DOCTYPE html><html><head><script src="/preload.js"></script><link rel="stylesheet" href="/app.css" /></head><body><div id="ac-root"></div><script src="/app.js"></script></body></html>\n',
    'utf8',
  );
  fs.writeFileSync(path.join(pub, 'app.css'), 'body { color: #fff; }\n', 'utf8');
  fs.writeFileSync(path.join(pub, 'app.js'), 'console.log("ac");\n', 'utf8');
  return pub;
}

test('P0-1: Anonymous index.html is blocked, Sidecar HTML never leaks daemonToken, and wsToken cannot access REST', async () => {
  const dir = fs.mkdtempSync(path.join(tmpBase(), 'ac-p0-auth-'));
  const pub1 = createFixturePublicDir(dir);
  const daemonNoUiToken = await startAcDaemonServer({
    dataDir: dir,
    pluginRoot: PLUGIN_ROOT,
    publicDir: pub1,
    defaultCwd: dir,
    disableSdk: true,
    silentHandshake: true,
    sidecarUiToken: '',
    port: 0,
  });

  const dir2 = fs.mkdtempSync(path.join(tmpBase(), 'ac-p0-sidecar-'));
  const pub2 = createFixturePublicDir(dir2);
  const daemonWithSidecar = await startAcDaemonServer({
    dataDir: dir2,
    pluginRoot: PLUGIN_ROOT,
    publicDir: pub2,
    defaultCwd: dir2,
    disableSdk: true,
    silentHandshake: true,
    sidecarUiToken: 'sidecar-secret-xyz',
    port: 0,
  });

  try {
    // 1. Standalone mode (no sidecarUiToken): unauthenticated GET / must be rejected (403)
    const anon = await httpGet(daemonNoUiToken.port, '/');
    assert.equal(anon.status, 403);
    assert.ok(!anon.text.includes(daemonNoUiToken.daemonToken));

    // 2. Sidecar mode: authenticated GET / must NOT contain master daemonToken!
    const sidecarPage = await httpGet(daemonWithSidecar.port, '/?token=sidecar-secret-xyz');
    assert.equal(sidecarPage.status, 200);
    assert.ok(!sidecarPage.text.includes(daemonWithSidecar.daemonToken), 'HTML must NEVER contain master daemonToken');
    assert.ok(sidecarPage.text.includes('sidecar-secret-xyz'));

    // 3. /api/bootstrap with daemonToken returns scoped wsToken, NOT master daemonToken
    const boot = await httpGet(daemonWithSidecar.port, `/api/bootstrap?cwd=${encodeURIComponent(dir2)}`, {
      Authorization: `Bearer ${daemonWithSidecar.daemonToken}`,
    });
    assert.equal(boot.status, 200);
    assert.ok(boot.json.wsUrl.includes('wsToken='));
    assert.ok(!boot.json.wsUrl.includes(daemonWithSidecar.daemonToken));

    // 4. Scoped wsToken MUST NOT access REST HTTP endpoints
    const wsToken = new URL(boot.json.wsUrl).searchParams.get('wsToken');
    const restAttempt = await httpGet(daemonWithSidecar.port, `/api/health?wsToken=${encodeURIComponent(wsToken)}`);
    assert.equal(restAttempt.status, 403);
  } finally {
    await daemonNoUiToken.close();
    await daemonWithSidecar.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('P0-2: Orchestrator fails closed on reviewer crash, unparsed output, or needs-attention without critical/high', async () => {
  const repo = fs.mkdtempSync(path.join(tmpBase(), 'ac-p0-orch-'));
  const data = fs.mkdtempSync(path.join(tmpBase(), 'ac-p0-orch-data-'));
  try {
    // Case A: Reviewer process fails (ok: false) with empty findings -> MUST NOT approve!
    const crashed = await runAutoOrchestration({
      cwd: repo,
      goal: 'Refactor payment service',
      maxRounds: 4,
      promptsDir: PROMPTS_DIR,
      schemasDir: SCHEMAS_DIR,
      dataDir: data,
      runners: {
        execWriter: async () => ({ ok: true, output: 'Edited files' }),
        execReviewer: async () => ({
          ok: false,
          stderr: 'codex crashed with exit 1',
          review: { parsed: false, verdict: 'needs-attention', findings: [], summary: '' },
        }),
      },
    });
    assert.equal(crashed.status, 'needs_human');
    assert.match(crashed.haltedReason, /failed closed/i);

    // Case B: Reviewer returns unparseable non-JSON prose (parsed: false, empty findings) -> MUST NOT approve!
    const unparsed = await runAutoOrchestration({
      cwd: repo,
      goal: 'Refactor auth service',
      maxRounds: 4,
      promptsDir: PROMPTS_DIR,
      schemasDir: SCHEMAS_DIR,
      dataDir: data,
      runners: {
        execWriter: async () => ({ ok: true, output: 'Edited files' }),
        execReviewer: async () => ({
          ok: true,
          review: { parsed: false, verdict: 'needs-attention', findings: [], summary: 'Malformed output' },
        }),
      },
    });
    assert.equal(unparsed.status, 'needs_human');
    assert.match(unparsed.haltedReason, /schema parsing/i);

    // Case C: Reviewer returns parsed needs-attention with only medium finding -> MUST NOT falsely approve!
    const mediumOnly = await runAutoOrchestration({
      cwd: repo,
      goal: 'Refactor worker queue',
      maxRounds: 3,
      promptsDir: PROMPTS_DIR,
      schemasDir: SCHEMAS_DIR,
      dataDir: data,
      runners: {
        execWriter: async () => ({ ok: true, output: 'Attempted fix' }),
        execReviewer: async () => ({
          ok: true,
          review: {
            parsed: true,
            verdict: 'needs-attention',
            summary: 'Missing timeout cleanup',
            findings: [
              {
                severity: 'medium',
                title: 'Timer leak',
                body: 'Timer not cleared',
                file: 'src/q.ts',
                line_start: 5,
                line_end: 9,
                confidence: 0.85,
                recommendation: 'clearTimeout',
              },
            ],
            next_steps: ['Clear timer'],
          },
        }),
      },
    });
    assert.equal(mediumOnly.status, 'needs_human');
    assert.equal(mediumOnly.roundsCompleted, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('P1-3: applyWorktreeToMain refuses conflicting untracked files BEFORE mutating tracked files', () => {
  const repo = fs.mkdtempSync(path.join(tmpBase(), 'ac-p1-wt-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'ac@test.local']);
    git(['config', 'user.name', 'AC']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n.ac/\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    const wt = createIsolatedWorktree(repo, { agent: 'codex', slug: 'conflict', carryDirty: false });
    fs.writeFileSync(path.join(wt.worktreePath, 'a.txt'), 'v2-from-wt\n');
    fs.writeFileSync(path.join(wt.worktreePath, 'extra.txt'), 'from-worktree\n');

    // Create a DIFFERENT untracked extra.txt in main
    fs.writeFileSync(path.join(repo, 'extra.txt'), 'local-precious-data\n');

    // Default apply MUST fail without touching a.txt or extra.txt!
    assert.throws(() => applyWorktreeToMain(repo, wt.worktreePath), /conflicting untracked file/i);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'v1\n');
    assert.equal(fs.readFileSync(path.join(repo, 'extra.txt'), 'utf8'), 'local-precious-data\n');

    // Explicit overwriteUntracked: true applies both cleanly
    const okRes = applyWorktreeToMain(repo, wt.worktreePath, { overwriteUntracked: true });
    assert.equal(okRes.appliedPatch, true);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'v2-from-wt\n');
    assert.equal(fs.readFileSync(path.join(repo, 'extra.txt'), 'utf8'), 'from-worktree\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('P1-4: WebSocket replays gap output emitted between bootstrap snapshot and WS subscribe + resyncs on overflow', async () => {
  const dir = fs.mkdtempSync(path.join(tmpBase(), 'ac-p1-gap-'));
  const daemon = await startAcDaemonServer({
    dataDir: dir,
    pluginRoot: PLUGIN_ROOT,
    defaultCwd: dir,
    disableSdk: true,
    silentHandshake: true,
    port: 0,
  });

  try {
    const authHeaders = { Authorization: `Bearer ${daemon.daemonToken}` };
    // Spawn pane and wait for first line
    daemon.ptyManager.spawnPane({
      paneId: 'gap-pane',
      agent: 'shell',
      cwd: dir,
      cmd: '/bin/sh',
      args: ['-c', 'echo FIRST_LINE; sleep 0.25; echo GAP_MISSED_LINE; sleep 3'],
    });

    // Wait briefly so FIRST_LINE is captured, then take bootstrap snapshot seq
    await new Promise((r) => setTimeout(r, 120));
    const boot = await httpGet(daemon.port, `/api/bootstrap?cwd=${encodeURIComponent(dir)}`, authHeaders);
    const snapSeq = boot.json.seq;
    const wsToken = new URL(boot.json.wsUrl).searchParams.get('wsToken');

    // Wait while disconnected so GAP_MISSED_LINE arrives AFTER bootstrap!
    await new Promise((r) => setTimeout(r, 350));

    // Connect WS with sinceSeq=snapSeq -> MUST replay GAP_MISSED_LINE!
    const frames = await readWsReplay(daemon.port, `wsToken=${encodeURIComponent(wsToken)}&sinceSeq=${snapSeq}`);
    const replayedText = frames
      .filter((f) => f.type === 'pty_data' && f.paneId === 'gap-pane')
      .map((f) => Buffer.from(f.dataB64, 'base64').toString('utf8'))
      .join('');
    assert.match(replayedText, /GAP_MISSED_LINE/);
    assert.ok(frames.some((f) => f.type === 'replay_complete'));

    // Simulate chunk ring-buffer eviction -> getReplaySince must return resyncSnapshots
    const paneObj = daemon.ptyManager.panes.get('gap-pane');
    paneObj.droppedBeforeSeq = snapSeq + 5;
    const overflowReplay = daemon.ptyManager.getReplaySince(snapSeq);
    assert.ok(overflowReplay.resyncSnapshots['gap-pane']?.serializedB64);
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-5: Concurrent ensureDaemon cold starts share a single daemon PID via cross-process lock', async () => {
  const dir = fs.mkdtempSync(path.join(tmpBase(), 'ac-p1-race-'));
  let spawnedPid = null;
  try {
    const results = await Promise.all([
      ensureDaemon({ pluginRoot: PLUGIN_ROOT, dataDir: dir }),
      ensureDaemon({ pluginRoot: PLUGIN_ROOT, dataDir: dir }),
      ensureDaemon({ pluginRoot: PLUGIN_ROOT, dataDir: dir }),
      ensureDaemon({ pluginRoot: PLUGIN_ROOT, dataDir: dir }),
    ]);
    const pids = new Set(results.map((r) => r.pid));
    const ports = new Set(results.map((r) => r.port));
    spawnedPid = results[0].pid;
    assert.equal(pids.size, 1, `Expected 1 shared daemon PID, got ${Array.from(pids).join(',')}`);
    assert.equal(ports.size, 1, `Expected 1 shared daemon port, got ${Array.from(ports).join(',')}`);
    assert.equal(fs.existsSync(path.join(dir, 'daemon.start.lock')), false);
  } finally {
    if (spawnedPid) {
      try {
        process.kill(spawnedPid, 'SIGTERM');
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Round-2 hardening: strict schema rejects invalid fields, writer commits cannot bypass review, PTY hides master token, read-only WS blocks input, and singleton lock rejects duplicate daemon', async () => {
  const { parseReviewOutput } = await import('../src/daemon/lib/prompts.mjs');
  const { collectReviewContext } = await import('../src/daemon/lib/git.mjs');

  // 1. Strict schema validation rejects missing required fields, extra keys, and invalid severity
  const missingSummary = parseReviewOutput(JSON.stringify({ verdict: 'approve', findings: [], next_steps: [] }));
  assert.equal(missingSummary.parsed, false);

  const extraKey = parseReviewOutput(
    JSON.stringify({ verdict: 'approve', summary: 'ok', findings: [], next_steps: [], bonus: true }),
  );
  assert.equal(extraKey.parsed, false);

  const badSeverity = parseReviewOutput(
    JSON.stringify({
      verdict: 'needs-attention',
      summary: 'bad',
      findings: [
        {
          severity: 'blocker',
          title: 'x',
          body: 'y',
          file: 'a.js',
          line_start: 1,
          line_end: 2,
          confidence: 0.9,
          recommendation: 'z',
        },
      ],
      next_steps: ['fix'],
    }),
  );
  assert.equal(badSeverity.parsed, false);

  // 2. Writer committing its changes cannot bypass cumulative `since-base` diff collection!
  const repo = fs.mkdtempSync(path.join(tmpBase(), 'ac-r2-commit-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'ac@test.local']);
    git(['config', 'user.name', 'AC']);
    fs.writeFileSync(path.join(repo, 'core.js'), 'export const a = 1;\n');
    git(['add', '.']);
    git(['commit', '-m', 'base']);
    const baseSha = git(['rev-parse', 'HEAD']).trim();

    // Writer edits AND commits (leaving working tree clean!)
    fs.writeFileSync(path.join(repo, 'core.js'), 'export const a = 999;\n');
    git(['add', 'core.js']);
    git(['commit', '-m', 'writer commit']);

    const uncommittedOnly = collectReviewContext(repo, { scope: 'uncommitted' });
    assert.equal(uncommittedOnly.empty, true);

    const cumulative = collectReviewContext(repo, { scope: 'since-base', base: baseSha });
    assert.equal(cumulative.empty, false);
    assert.ok(cumulative.changedFiles.includes('core.js'));
    assert.match(cumulative.diff, /\+export const a = 999;/);

    // 3. Symlinked destination ancestor in worktree apply is rejected before mutating main!
    const outsideDir = fs.mkdtempSync(path.join(tmpBase(), 'ac-r2-outside-'));
    try {
      const wt = createIsolatedWorktree(repo, { agent: 'claude', slug: 'sym', carryDirty: false });
      fs.mkdirSync(path.join(wt.worktreePath, 'linked'), { recursive: true });
      fs.writeFileSync(path.join(wt.worktreePath, 'linked', 'pwn.txt'), 'escape');
      fs.symlinkSync(outsideDir, path.join(repo, 'linked'));

      assert.throws(() => applyWorktreeToMain(repo, wt.worktreePath), /symlink/i);
      assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.txt')), false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }

  // 4. Singleton instance lock rejects second daemon on same dataDir, PTY env has NO master token,
  //    and read-only wsToken rejects WS input frames!
  const dir = fs.mkdtempSync(path.join(tmpBase(), 'ac-r2-sec-'));
  const d1 = await startAcDaemonServer({
    dataDir: dir,
    pluginRoot: PLUGIN_ROOT,
    defaultCwd: dir,
    disableSdk: true,
    silentHandshake: true,
    port: 0,
  });
  try {
    // Second daemon on same dataDir must fail immediately before binding/serving
    await assert.rejects(
      () =>
        startAcDaemonServer({
          dataDir: dir,
          pluginRoot: PLUGIN_ROOT,
          defaultCwd: dir,
          disableSdk: true,
          silentHandshake: true,
          port: 0,
        }),
      /already owns/i,
    );

    // Verify PTY env NEVER receives AC_DAEMON_TOKEN
    d1.ptyManager.spawnPane({
      paneId: 'env-check',
      agent: 'shell',
      cwd: dir,
      cmd: '/bin/sh',
      args: ['-c', 'echo "TOK=[$AC_DAEMON_TOKEN]"; sleep 2'],
    });
    await new Promise((r) => setTimeout(r, 200));
    const scr = d1.ptyManager.readCleanScreen('env-check');
    assert.match(scr.screenText, /TOK=\[\]/);
    assert.ok(!scr.screenText.includes(d1.daemonToken));

    // Verify per-pane scoped hookToken works for its own pane and is rejected for another pane
    const paneObj = d1.ptyManager.panes.get('env-check');
    assert.equal(d1.ptyManager.verifyPaneHookToken('env-check', paneObj.hookToken), true);
    assert.equal(d1.ptyManager.verifyPaneHookToken('other-pane', paneObj.hookToken), false);

    // Verify snapshot seq accurately reflects appliedSeq (never ahead of queued async writes!)
    const snap = d1.ptyManager.getSerializedSnapshot('env-check');
    assert.ok(snap.seq <= d1.ptyManager.globalSeq);

    // Verify scoped wsToken is strictly read-only: sending `input` frame returns `read_only_stream` error
    const boot = await httpGet(d1.port, `/api/bootstrap?cwd=${encodeURIComponent(dir)}`, {
      Authorization: `Bearer ${d1.daemonToken}`,
    });
    assert.equal(boot.json.protocolVersion, 2);
    const wsToken = new URL(boot.json.wsUrl).searchParams.get('wsToken');

    const errFrame = await new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: d1.port }, () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          [
            `GET /ws?wsToken=${encodeURIComponent(wsToken)} HTTP/1.1`,
            `Host: 127.0.0.1:${d1.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            '',
            '',
          ].join('\r\n'),
        );
      });
      let headerDone = false;
      let raw = Buffer.alloc(0);
      let body = Buffer.alloc(0);
      const timer = setTimeout(() => {
        sock.destroy();
        resolve(null);
      }, 1500);
      sock.on('data', (chunk) => {
        if (!headerDone) {
          raw = Buffer.concat([raw, chunk]);
          const idx = raw.indexOf('\r\n\r\n');
          if (idx !== -1) {
            headerDone = true;
            body = raw.subarray(idx + 4);
            // Send a masked RFC-6455 text frame attempting `input` with read-only wsToken
            const payload = Buffer.from(JSON.stringify({ type: 'input', paneId: 'env-check', data: 'whoami\r' }), 'utf8');
            const mask = crypto.randomBytes(4);
            const masked = Buffer.alloc(payload.length);
            for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
            const hdr = Buffer.alloc(2);
            hdr[0] = 0x81;
            hdr[1] = 0x80 | payload.length;
            sock.write(Buffer.concat([hdr, mask, masked]));
          }
        } else {
          body = Buffer.concat([body, chunk]);
        }
        if (headerDone) {
          const frames = decodeWsFrames(body);
          const found = frames.find((f) => f.type === 'error' && f.code === 'read_only_stream');
          if (found) {
            clearTimeout(timer);
            sock.destroy();
            resolve(found);
          }
        }
      });
      sock.on('error', reject);
    });
    assert.equal(errFrame?.code, 'read_only_stream');
  } finally {
    await d1.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Round-3 hardening: malformed null hook cannot crash daemon, Sidecar/DATA envs stripped from PTY, root JSON array rejected, per-pane cursors prevent duplicate busy-pane replay, and rollback preserves concurrent git staging', async () => {
  const { parseReviewOutput } = await import('../src/daemon/lib/prompts.mjs');

  // 1. Root JSON array containing an approval object MUST fail strict schema parsing!
  const arrResp = parseReviewOutput(
    JSON.stringify([{ verdict: 'approve', summary: 'ok', findings: [], next_steps: [] }, { extra: 1 }]),
  );
  assert.equal(arrResp.parsed, false);

  const mixedProse = parseReviewOutput(
    `Sure! Here is the JSON:\n{"verdict":"approve","summary":"ok","findings":[],"next_steps":[]}`,
  );
  assert.equal(mixedProse.parsed, false);

  // 2. Malformed `null` hook payload returns 400 cleanly (daemon stays alive!) + Sidecar/DATA envs stripped from PTY
  const dir = fs.mkdtempSync(path.join(tmpBase(), 'ac-r3-'));
  const prevSidecar = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  const prevData = process.env.AC_DATA_DIR;
  process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'secret-sidecar-tok';
  process.env.AC_DATA_DIR = dir;

  const d = await startAcDaemonServer({
    dataDir: dir,
    pluginRoot: PLUGIN_ROOT,
    defaultCwd: dir,
    disableSdk: true,
    silentHandshake: true,
    sidecarUiToken: 'secret-sidecar-tok',
    port: 0,
  });

  try {
    d.ptyManager.spawnPane({
      paneId: 'idle-pane',
      agent: 'shell',
      cwd: dir,
      cmd: '/bin/sh',
      args: ['-c', 'echo "SC=[$ANTIGRAVITY_SIDECAR_UI_TOKEN] DD=[$AC_DATA_DIR]"; sleep 3'],
    });
    d.ptyManager.spawnPane({
      paneId: 'busy-pane',
      agent: 'shell',
      cwd: dir,
      cmd: '/bin/sh',
      args: ['-c', 'echo BUSY_1; sleep 0.15; echo BUSY_2; sleep 3'],
    });

    await new Promise((r) => setTimeout(r, 260));
    const idleScreen = d.ptyManager.readCleanScreen('idle-pane');
    assert.match(idleScreen.screenText, /SC=\[\] DD=\[\]/);

    // Send malformed JSON `null` to scoped hook endpoint -> 400 (NOT uncaught crash!)
    const paneHookTok = d.ptyManager.panes.get('idle-pane').hookToken;
    const badHookStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: d.port,
          method: 'POST',
          path: '/api/hooks/claude?paneId=idle-pane&event=Stop',
          headers: {
            Authorization: `Bearer ${paneHookTok}`,
            'Content-Type': 'application/json',
            'Content-Length': '4',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.write('null');
      req.end();
    });
    assert.equal(badHookStatus, 400);

    // Daemon must still be healthy after malformed hook!
    const stillAlive = await httpGet(d.port, '/api/health', { Authorization: `Bearer ${d.daemonToken}` });
    assert.equal(stillAlive.status, 200);

    // Per-pane cursors: bootstrap captures idle-pane at low seq and busy-pane at higher seq;
    // replaying with per-pane cursors MUST NOT duplicate BUSY_1/BUSY_2!
    const boot = await httpGet(d.port, `/api/bootstrap?cwd=${encodeURIComponent(dir)}`, {
      Authorization: `Bearer ${d.daemonToken}`,
    });
    const replay = d.ptyManager.getReplaySince(0, null, {
      paneCursors: boot.json.paneCursors,
      eventSeq: boot.json.eventSeq,
    });
    assert.equal(replay.chunksByPane['busy-pane'], undefined);
  } finally {
    await d.close();
    if (prevSidecar === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevSidecar;
    if (prevData === undefined) delete process.env.AC_DATA_DIR;
    else process.env.AC_DATA_DIR = prevData;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. Worktree rollback does NOT wipe concurrent git index staging!
  const repo = fs.mkdtempSync(path.join(tmpBase(), 'ac-r3-git-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'ac@test.local']);
    git(['config', 'user.name', 'AC']);
    fs.writeFileSync(path.join(repo, '中文文件.txt'), 'init\n');
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'orig\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n.ac/\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    const wt = createIsolatedWorktree(repo, { agent: 'codex', slug: 'unicode', carryDirty: false });
    fs.writeFileSync(path.join(wt.worktreePath, '中文文件.txt'), 'edited-in-wt\n');
    fs.writeFileSync(path.join(wt.worktreePath, 'clash.txt'), 'from-wt\n');

    // Stage a separate file in main's index & create conflicting untracked clash.txt
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'user-staged-work\n');
    git(['add', 'staged.txt']);
    fs.writeFileSync(path.join(repo, 'clash.txt'), 'local-clash\n');

    assert.throws(() => applyWorktreeToMain(repo, wt.worktreePath), /conflicting untracked file/i);
    // Main's staged index entry and non-ASCII file must remain completely untouched
    const stagedDiff = git(['diff', '--cached', '--name-only']).trim();
    assert.equal(stagedDiff, 'staged.txt');
    assert.equal(fs.readFileSync(path.join(repo, '中文文件.txt'), 'utf8'), 'init\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('v0.2.1 Sidecar Transparent Proxy Mode shares primary daemon panes without exit-1 crash and rewrites asset tokens', async () => {
  const dir = fs.mkdtempSync(path.join(tmpBase(), 'ac-sidecar-proxy-'));
  const pub = createFixturePublicDir(dir);
  // 1. Primary headless daemon starts first (like MCP ac_open_panel)
  const primary = await startAcDaemonServer({
    dataDir: dir,
    pluginRoot: PLUGIN_ROOT,
    publicDir: pub,
    defaultCwd: dir,
    disableSdk: true,
    silentHandshake: true,
    sidecarUiToken: '',
    port: 0,
  });

  // 2. Sidecar UI host starts on the SAME dataDir with sidecarUiToken -> enters proxyMode instead of crashing!
  const sidecar = await startAcDaemonServer({
    dataDir: dir,
    pluginRoot: PLUGIN_ROOT,
    publicDir: pub,
    defaultCwd: dir,
    disableSdk: true,
    silentHandshake: true,
    sidecarUiToken: 'sc-ui-token-777',
    port: 0,
  });

  try {
    assert.equal(primary.proxyMode, false);
    assert.equal(sidecar.proxyMode, true);

    primary.ptyManager.spawnPane({
      paneId: 'shared-live-pane',
      agent: 'shell',
      cwd: dir,
      cmd: '/bin/sh',
      args: ['-c', 'echo SHARED_PROXY_OK; sleep 2'],
    });

    // Sidecar HTML must return 200, rewrite asset URLs with ?token=, and never leak master daemonToken
    const htmlRes = await httpGet(sidecar.port, '/?token=sc-ui-token-777');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('/app.css?token=sc-ui-token-777'));
    assert.ok(htmlRes.text.includes('/app.js?token=sc-ui-token-777'));
    assert.ok(!htmlRes.text.includes(primary.daemonToken));

    // Sidecar static JS/CSS with token succeeds
    const cssRes = await httpGet(sidecar.port, '/app.css?token=sc-ui-token-777');
    assert.equal(cssRes.status, 200);

    // Sidecar /api/bootstrap proxies transparently to primary daemon and sees shared-live-pane (without wsUrl!)
    const bootRes = await httpGet(sidecar.port, `/api/bootstrap?cwd=${encodeURIComponent(dir)}&token=sc-ui-token-777`);
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.json.wsUrl, '');
    assert.ok(bootRes.json.panes.some((p) => p.paneId === 'shared-live-pane'));
  } finally {
    await sidecar.close();
    await primary.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Unified MCP App layout has no duplicate sidecar manifest and persists last active workspace cwd', async () => {
  assert.equal(
    fs.existsSync(path.join(PLUGIN_ROOT, 'sidecars')),
    false,
    'plugins/ac/sidecars must not exist when unified on MCP App (avoids duplicate Aux Pane tab)',
  );
  assert.equal(
    fs.existsSync(path.join(PLUGIN_ROOT, 'runtime', 'daemon.mjs')),
    true,
    'Bundled persistent daemon must exist at plugins/ac/runtime/daemon.mjs',
  );

  const dir = fs.mkdtempSync(path.join(tmpBase(), 'ac-last-cwd-'));
  const projectA = path.join(dir, 'project-a');
  const wtDir = path.join(projectA, '.worktrees', 'ac-claude-demo');
  fs.mkdirSync(wtDir, { recursive: true });

  const daemon1 = await startAcDaemonServer({
    dataDir: dir,
    pluginRoot: PLUGIN_ROOT,
    defaultCwd: dir,
    disableSdk: true,
    silentHandshake: true,
    sidecarUiToken: '',
    port: 0,
  });

  let daemon2 = null;
  try {
    // Bootstrap with explicit projectA persists last-workspace.json
    const b1 = await httpGet(daemon1.port, `/api/bootstrap?cwd=${encodeURIComponent(projectA)}`, {
      Authorization: `Bearer ${daemon1.daemonToken}`,
    });
    assert.equal(b1.status, 200);
    assert.equal(b1.json.cwd, projectA);

    // Bootstrapping inside a .worktrees path must NOT overwrite persisted main projectA
    const bWt = await httpGet(daemon1.port, `/api/bootstrap?cwd=${encodeURIComponent(wtDir)}`, {
      Authorization: `Bearer ${daemon1.daemonToken}`,
    });
    assert.equal(bWt.status, 200);
    assert.equal(bWt.json.cwd, wtDir);

    await daemon1.close();

    // Cold restart with NO defaultCwd recovers persisted projectA!
    daemon2 = await startAcDaemonServer({
      dataDir: dir,
      pluginRoot: PLUGIN_ROOT,
      disableSdk: true,
      silentHandshake: true,
      sidecarUiToken: '',
      port: 0,
    });
    const b2 = await httpGet(daemon2.port, '/api/bootstrap', {
      Authorization: `Bearer ${daemon2.daemonToken}`,
    });
    assert.equal(b2.status, 200);
    assert.equal(b2.json.cwd, projectA);

    // Requesting bootstrap with internal plugin dir must NOT poison activeWorkspaceCwd
    const fakePluginDir = path.join(dir, '.gemini', 'config', 'plugins', 'ac');
    fs.mkdirSync(fakePluginDir, { recursive: true });
    const bPlugin = await httpGet(daemon2.port, `/api/bootstrap?cwd=${encodeURIComponent(fakePluginDir)}`, {
      Authorization: `Bearer ${daemon2.daemonToken}`,
    });
    assert.equal(bPlugin.status, 200);
    assert.equal(bPlugin.json.cwd, projectA);
  } finally {
    if (daemon2) await daemon2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
