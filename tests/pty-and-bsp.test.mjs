import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PtyManager } from '../src/daemon/lib/pty-manager.mjs';
import {
  collectLeafIds,
  computeFlatGeometry,
  createLeaf,
  removeNode,
  reorientTree,
  splitNode,
} from '../src/ui/bsp-layout.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PTY_BRIDGE = path.resolve(__dirname, '../plugins/ac/runtime/pty_bridge.py');

test('BSP layout flat-geometry splitting, narrow mode, maximize, and removal', () => {
  let root = createLeaf('p1');
  root = splitNode(root, 'p1', 'p2', 'vertical', 0.5);
  root = splitNode(root, 'p2', 'p3', 'horizontal', 0.5);

  assert.deepEqual(collectLeafIds(root), ['p1', 'p2', 'p3']);

  const wide = computeFlatGeometry(root, { allPaneIds: ['p1', 'p2', 'p3'] });
  assert.deepEqual(wide.p1, { left: 0, top: 0, width: 50, height: 100, visible: true });
  assert.deepEqual(wide.p2, { left: 50, top: 0, width: 50, height: 50, visible: true });
  assert.deepEqual(wide.p3, { left: 50, top: 50, width: 50, height: 50, visible: true });

  const maxed = computeFlatGeometry(root, { allPaneIds: ['p1', 'p2', 'p3'], maximizedId: 'p2' });
  assert.equal(maxed.p2.width, 100);
  assert.equal(maxed.p2.visible, true);
  assert.equal(maxed.p1.visible, false);

  const narrowTab = computeFlatGeometry(root, {
    allPaneIds: ['p1', 'p2', 'p3'],
    narrowMode: true,
    activeTabId: 'p2',
  });
  assert.equal(narrowTab.p2.visible, true);
  assert.equal(narrowTab.p1.visible, false);

  const narrowSplit = computeFlatGeometry(root, {
    allPaneIds: ['p1', 'p2', 'p3'],
    narrowMode: true,
    activeTabId: 'p1',
    narrowVerticalSplit: true,
  });
  assert.equal(narrowSplit.p1.height, 50);
  assert.equal(narrowSplit.p2.height, 50);
  assert.equal(narrowSplit.p3.visible, false);

  // Clicking the bottom pane p2 while p1 is secondary must NOT swap their positions
  const narrowStable = computeFlatGeometry(root, {
    allPaneIds: ['p1', 'p2', 'p3'],
    narrowMode: true,
    activeTabId: 'p2',
    secondaryTabId: 'p1',
    layoutMode: 'horizontal',
  });
  assert.deepEqual(narrowStable.p1, { left: 0, top: 0, width: 100, height: 50, visible: true });
  assert.deepEqual(narrowStable.p2, { left: 0, top: 50, width: 100, height: 50, visible: true });

  // Explicit left/right split works in narrow mode too
  const narrowSideBySide = computeFlatGeometry(root, {
    allPaneIds: ['p1', 'p2', 'p3'],
    narrowMode: true,
    activeTabId: 'p1',
    layoutMode: 'vertical',
  });
  assert.deepEqual(narrowSideBySide.p1, { left: 0, top: 0, width: 50, height: 100, visible: true });
  assert.deepEqual(narrowSideBySide.p2, { left: 50, top: 0, width: 50, height: 100, visible: true });

  // Re-orienting wide tree to horizontal stacks all 3 panes cleanly in equal rows
  const reoriented = reorientTree(root, 'horizontal');
  const wideHorizontal = computeFlatGeometry(reoriented, {
    allPaneIds: ['p1', 'p2', 'p3'],
    layoutMode: 'horizontal',
  });
  assert.equal(wideHorizontal.p1.width, 100);
  assert.equal(wideHorizontal.p2.width, 100);
  assert.equal(wideHorizontal.p3.width, 100);
  assert.ok(Math.abs(wideHorizontal.p1.height - 100 / 3) < 0.01);
  assert.ok(Math.abs(wideHorizontal.p2.height - 100 / 3) < 0.01);
  assert.ok(Math.abs(wideHorizontal.p3.height - 100 / 3) < 0.01);

  // Explicit single mode focuses active pane even in wide viewport
  const wideSingle = computeFlatGeometry(root, {
    allPaneIds: ['p1', 'p2', 'p3'],
    activeTabId: 'p3',
    layoutMode: 'single',
  });
  assert.equal(wideSingle.p3.visible, true);
  assert.equal(wideSingle.p3.width, 100);
  assert.equal(wideSingle.p1.visible, false);

  root = removeNode(root, 'p2');
  assert.deepEqual(collectLeafIds(root), ['p1', 'p3']);
});

test('Python PTY bridge + @xterm/headless snapshot, resize, OAuth stripping, and reactive hooks', async () => {
  const tmpBase = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tmpData = fs.mkdtempSync(path.join(tmpBase, 'ac-pty-test-'));
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  const prevOpenai = process.env.OPENAI_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-should-be-stripped';
  process.env.OPENAI_API_KEY = 'sk-openai-should-be-stripped';

  const mgr = new PtyManager({ ptyBridgePath: PTY_BRIDGE, dataDir: tmpData });
  try {
    const pane = mgr.spawnPane({
      paneId: 'test-sh',
      agent: 'shell',
      cwd: tmpData,
      oauthProtected: true,
      cmd: '/bin/sh',
      args: ['-c', 'echo "ANTH=$ANTHROPIC_API_KEY OPEN=$OPENAI_API_KEY MANAGED=$AC_MANAGED DEPTH=$AC_HOOK_DEPTH"; sleep 4'],
      cols: 100,
      rows: 30,
    });

    assert.equal(pane.paneId, 'test-sh');

    // Wait for PTY output deterministically (handles parallel test load cleanly)
    let screen = mgr.readCleanScreen('test-sh', { maxLines: 20 });
    const deadline = Date.now() + 4000;
    while (!screen.screenText.includes('MANAGED=1') && Date.now() < deadline) {
      await mgr.pollUpdates({ sinceSeq: mgr.globalSeq, paneIds: ['test-sh'], maxWaitMs: 300 });
      await new Promise((r) => setTimeout(r, 40));
      screen = mgr.readCleanScreen('test-sh', { maxLines: 20 });
    }
    assert.match(screen.screenText, /ANTH=\s+OPEN=\s+MANAGED=1\s+DEPTH=1/);

    // Verify serialized VT snapshot works
    const snap = mgr.getSerializedSnapshot('test-sh');
    assert.ok(snap.serializedB64.length > 0);
    assert.equal(snap.cols, 100);

    // Verify resize propagates
    assert.equal(mgr.resizePane('test-sh', 132, 42), true);
    assert.equal(mgr.getPaneSummary('test-sh').cols, 132);

    // Verify human takeover queues programmatic prompt injection and wakes waitForEvent immediately
    mgr.setHumanTakeover('test-sh', true);
    const queued = mgr.injectPrompt('test-sh', 'echo hello');
    assert.equal(queued.queued, true);
    assert.match(queued.reason, /human takeover/i);
    const takeoverWake = await mgr.waitForEvent({ paneIds: ['test-sh'], timeoutMs: 1000 });
    assert.equal(takeoverWake.reason, 'human_takeover');

    // Release takeover, then verify reactive wait wakes immediately on PermissionRequest Hook
    mgr.setHumanTakeover('test-sh', false);
    const waitPromise = mgr.waitForEvent({ paneIds: ['test-sh'], timeoutMs: 5000 });
    setTimeout(() => {
      mgr.handleHookEvent({
        paneId: 'test-sh',
        agent: 'claude',
        eventName: 'PermissionRequest',
        payload: { tool_name: 'Edit' },
      });
    }, 60);
    const woke = await waitPromise;
    assert.equal(woke.reason, 'waiting_approval');
    assert.equal(woke.pane.status, 'waiting_approval');

    // Verify Codex writer spawn spec never mixes conflicting `-s` and `--approve-for-me`
    const codexWriterSpec = mgr._buildSpawnSpec({
      paneId: 'codex-w',
      agent: 'codex',
      role: 'writer',
      sandbox: 'workspace-write',
      cwd: tmpData,
    });
    assert.ok(codexWriterSpec.args.includes('--approve-for-me'));
    assert.ok(!codexWriterSpec.args.includes('-s'), 'Codex writer must not combine -s with --approve-for-me');

    const codexReviewerSpec = mgr._buildSpawnSpec({
      paneId: 'codex-r',
      agent: 'codex',
      role: 'reviewer',
      sandbox: 'read-only',
      cwd: tmpData,
    });
    assert.ok(codexReviewerSpec.args.includes('-s'));
    assert.ok(!codexReviewerSpec.args.includes('--approve-for-me'));

    // Verify non-hook Codex TUI wakes waitForEvent with turn_done once output settles back to `› ` prompt
    mgr.spawnPane({
      paneId: 'mock-codex-tui',
      agent: 'codex',
      cwd: tmpData,
      cmd: '/bin/sh',
      args: [
        '-c',
        'printf "› Ask Codex to do anything\\n"; read line; sleep 0.35; printf "• Finished summary\\n› Ask Codex to do anything\\n"; sleep 10',
      ],
      cols: 100,
      rows: 30,
    });
    await new Promise((r) => setTimeout(r, 250));
    mgr.injectPrompt('mock-codex-tui', 'summarize report');
    const codexDone = await mgr.waitForEvent({ paneIds: ['mock-codex-tui'], timeoutMs: 8000, stallThresholdMs: 25000 });
    assert.equal(codexDone.reason, 'turn_done');
    assert.equal(codexDone.event?.source, 'vt_idle');
    assert.equal(codexDone.pane.status, 'done');
  } finally {
    mgr.shutdownAll();
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenai;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
