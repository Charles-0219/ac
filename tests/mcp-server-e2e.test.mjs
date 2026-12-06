import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = path.resolve(__dirname, '../plugins/ac/runtime/mcp-server.mjs');

function createMockCodexBin(dir) {
  const binPath = path.join(dir, 'mock-codex');
  fs.writeFileSync(
    binPath,
    `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('codex-cli 0.173.0-mock');
  process.exit(0);
}
const outIdx = args.indexOf('-o');
const outFile = outIdx !== -1 ? args[outIdx + 1] : '';
const modelIdx = args.indexOf('-m');
const model = modelIdx !== -1 ? args[modelIdx + 1] : '';
const isReviewSchema = args.includes('--output-schema');
const payload = isReviewSchema
  ? JSON.stringify({
      verdict: 'approve',
      summary: 'Mock adversarial review passed cleanly.',
      findings: [],
      next_steps: ['Ready to ship.']
    })
  : JSON.stringify({ ok: true, model, args });
if (outFile) fs.writeFileSync(outFile, payload, 'utf8');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'mock-codex-thread-99' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: payload } }));
`,
    { mode: 0o755 },
  );
  return binPath;
}

test('MCP server full JSON-RPC handshake, ui:// resource, ac_setup, ac_adversarial_review, and spark alias', async () => {
  const tmpBase = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'ac-mcp-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'ac@test.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'AC'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'hello.js'), 'export const x = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'hello.js'), 'export const x = 2;\n');

  const mockCodex = createMockCodexBin(tmpDir);

  const child = spawn(process.execPath, [MCP_SERVER, `--data-dir=${dataDir}`], {
    cwd: repoDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AC_CODEX_BIN: mockCodex,
      AC_DATA_DIR: dataDir,
      AC_DEFAULT_CWD: repoDir,
    },
  });

  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    } catch {}
  });

  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 15_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(t);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  try {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.serverInfo.name, 'ac-hub');
    assert.ok(init.result.capabilities.resources);
    assert.ok(init.result.capabilities.tools);

    const toolsRes = await rpc('tools/list');
    const names = toolsRes.result.tools.map((t) => t.name);
    assert.ok(names.includes('ac_open_panel'));
    assert.ok(names.includes('ac_orchestrate'));
    assert.ok(names.includes('ac_adversarial_review'));
    assert.ok(names.includes('ac_pty_bootstrap'));

    const openTool = toolsRes.result.tools.find((t) => t.name === 'ac_open_panel');
    assert.equal(openTool._meta.ui.resourceUri, 'ui://ac/monitor.html');
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);

    const terminalTool = toolsRes.result.tools.find((t) => t.name === 'ac_open_terminal');
    assert.equal(terminalTool._meta.ui.resourceUri, 'ui://ac/workbench.html');
    assert.equal(terminalTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);

    const openRes = await rpc('tools/call', {
      name: 'ac_open_panel',
      arguments: { cwd: repoDir },
    });
    assert.equal(openRes.result.structuredContent.ok, true);
    assert.equal(openRes.result.structuredContent.cwd, repoDir);
    assert.ok(!openRes.result.content[0].text.includes('sidecar://'));
    assert.equal(openRes.result.structuredContent.sidecarLink, undefined);

    const readUi = await rpc('resources/read', { uri: 'ui://ac/workbench.html' });
    const uiItem = readUi.result.contents[0];
    assert.equal(uiItem.mimeType, 'text/html;profile=mcp-app');
    assert.ok(uiItem.text.includes('id="ac-root"'));
    assert.ok(uiItem._meta.ui.csp.connectDomains.some((d) => d.startsWith('ws://127.0.0.1:')));

    // Test ac_setup toggle
    const setupOn = await rpc('tools/call', {
      name: 'ac_setup',
      arguments: { cwd: repoDir, action: 'enable-review-gate' },
    });
    assert.equal(setupOn.result.structuredContent.config.reviewGateEnabled, true);

    // Test ac_adversarial_review via mock Codex
    const adv = await rpc('tools/call', {
      name: 'ac_adversarial_review',
      arguments: { cwd: repoDir, scope: 'uncommitted', focus: 'edge cases' },
    });
    assert.equal(adv.result.structuredContent.review.verdict, 'approve');
    assert.equal(adv.result.structuredContent.sessionId, 'mock-codex-thread-99');

    // Test ac_worktree_manage returns graceful tool isError (not JSON-RPC -32603 crash) on non-git folder
    const nonGitDir = path.join(tmpDir, 'not-a-repo');
    fs.mkdirSync(nonGitDir, { recursive: true });
    const badWt = await rpc('tools/call', {
      name: 'ac_worktree_manage',
      arguments: { action: 'create', cwd: nonGitDir, agent: 'claude' },
    });
    assert.equal(badWt.error, undefined, 'Non-git worktree error must not be a raw JSON-RPC protocol error');
    assert.equal(badWt.result.isError, true);
    assert.equal(badWt.result.structuredContent.notGitRepo, true);

    // Test ac_rescue spark model alias mapping + pinned workspace skill handoff
    const demoSkillDir = path.join(repoDir, '.agents', 'skills', 'demo-style');
    fs.mkdirSync(demoSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(demoSkillDir, 'SKILL.md'),
      '---\nname: demo-style\ndescription: Demo coding style skill\n---\n\n# Demo Style\nKeep exports pure.\n',
      'utf8',
    );
    const rescue = await rpc('tools/call', {
      name: 'ac_rescue',
      arguments: {
        cwd: repoDir,
        agent: 'codex',
        task: 'check hello.js',
        model: 'spark',
        sandbox: 'read-only',
        skills: ['demo-style'],
      },
    });
    assert.match(rescue.result.structuredContent.output, /gpt-5\.3-codex-spark/);
    assert.equal(rescue.result.structuredContent.pinnedSkills.length, 1);
    assert.equal(rescue.result.structuredContent.pinnedSkills[0].qualifiedName, 'workspace/demo-style');
    assert.ok(fs.existsSync(rescue.result.structuredContent.pinnedSkills[0].stagedSkillPath));
  } finally {
    // Shut down any auto-spawned test daemon
    try {
      const daemonInfoPath = path.join(dataDir, 'daemon.json');
      if (fs.existsSync(daemonInfoPath)) {
        const info = JSON.parse(fs.readFileSync(daemonInfoPath, 'utf8'));
        if (info?.pid) process.kill(info.pid, 'SIGTERM');
      }
    } catch {}
    child.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
