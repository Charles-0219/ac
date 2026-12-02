import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateStopHook } from '../plugins/ac/runtime/hooks/stop-review-gate.mjs';
import { chooseDynamicStrategy, runAutoOrchestration } from '../src/daemon/lib/orchestrator.mjs';
import { saveWorkspaceConfig } from '../src/daemon/lib/state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = path.resolve(__dirname, '../plugins/ac/prompts');
const SCHEMAS_DIR = path.resolve(__dirname, '../plugins/ac/schemas');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test('Dynamic router chooses Claude-impl, Codex-impl, or Dual-Worktree Race accurately', () => {
  assert.equal(chooseDynamicStrategy('Refactor the dashboard UI component architecture').strategy, 'claude-impl-codex-review');
  assert.equal(chooseDynamicStrategy('Investigate and fix concurrency race condition deadlock in cache').strategy, 'codex-impl-claude-review');
  assert.equal(chooseDynamicStrategy('Compare approaches via dual worktree race for billing engine').strategy, 'dual-worktree-race');
});

test('High-autonomy loop repairs on round 2 and circuit-breaks on repeated identical findings', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-orch-'));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-orch-data-'));
  try {
    // Scenario 1: Round 1 flags HIGH, Round 2 fixes & approves
    let writerCalls = 0;
    const passRes = await runAutoOrchestration({
      cwd: tmpRepo,
      goal: 'Refactor auth module',
      maxRounds: 4,
      promptsDir: PROMPTS_DIR,
      schemasDir: SCHEMAS_DIR,
      dataDir: tmpData,
      runners: {
        execWriter: async ({ round }) => {
          writerCalls += 1;
          return { ok: true, output: `Implemented round ${round}`, sessionId: `w-${round}` };
        },
        execReviewer: async ({ round }) => {
          if (round === 1) {
            return {
              ok: true,
              reviewer: 'codex',
              targetLabel: 'uncommitted',
              sessionId: 'r-1',
              review: {
                parsed: true,
                verdict: 'needs-attention',
                summary: 'Race window found.',
                findings: [
                  {
                    severity: 'high',
                    title: 'Missing CAS lock',
                    body: 'Concurrent refresh can race',
                    file: 'src/auth.ts',
                    line_start: 10,
                    line_end: 20,
                    confidence: 0.9,
                    recommendation: 'Use CAS',
                  },
                ],
                next_steps: ['Add CAS lock'],
              },
            };
          }
          return {
            ok: true,
            reviewer: 'codex',
            targetLabel: 'uncommitted',
            sessionId: 'r-2',
            review: { parsed: true, verdict: 'approve', summary: 'Clean.', findings: [], next_steps: [] },
          };
        },
      },
    });
    assert.equal(passRes.status, 'completed');
    assert.equal(passRes.roundsCompleted, 2);
    assert.equal(writerCalls, 2);

    // Scenario 2: Identical HIGH finding repeats -> Circuit breaker halts at round 2!
    const stuckRes = await runAutoOrchestration({
      cwd: tmpRepo,
      goal: 'Fix concurrency bug',
      maxRounds: 4,
      promptsDir: PROMPTS_DIR,
      schemasDir: SCHEMAS_DIR,
      dataDir: tmpData,
      runners: {
        execWriter: async ({ round }) => ({ ok: true, output: `Attempt ${round}` }),
        execReviewer: async () => ({
          ok: true,
          reviewer: 'claude',
          targetLabel: 'uncommitted',
          review: {
            parsed: true,
            verdict: 'needs-attention',
            summary: 'Still broken.',
            findings: [
              {
                severity: 'critical',
                title: 'Still missing lock',
                body: 'Exact same race',
                file: 'src/cache.ts',
                line_start: 40,
                line_end: 55,
                confidence: 0.95,
                recommendation: 'Lock it',
              },
            ],
            next_steps: [],
          },
        }),
      },
    });
    assert.equal(stuckRes.status, 'needs_human');
    assert.equal(stuckRes.roundsCompleted, 2);
    assert.match(stuckRes.haltedReason, /Circuit breaker/i);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Stop Review Gate enforces all 5 guards (disabled, continuationActive, non-normal, fingerprint dedup, BLOCK)', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-stop-hook-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-stop-data-'));
  try {
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'ac@test.local']);
    git(repo, ['config', 'user.name', 'AC Tester']);
    fs.writeFileSync(path.join(repo, 'index.js'), 'export const a = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    fs.writeFileSync(path.join(repo, 'index.js'), 'export const a = 2;\n');

    let calls = 0;
    const fakeReviewer = async () => {
      calls += 1;
      return { output: 'BLOCK: Missing null guard on index.js:1' };
    };

    // Guard 2: Disabled by default -> zero calls
    const rDisabled = await evaluateStopHook({ cwd: repo, terminationReason: 'NO_TOOL_CALL' }, { dataDir, runReviewer: fakeReviewer });
    assert.deepEqual(rDisabled, {});
    assert.equal(calls, 0);

    // Enable gate
    saveWorkspaceConfig(repo, { reviewGateEnabled: true }, dataDir);

    // Guard 3: continuationActive === true -> zero calls (prevents infinite loop!)
    const rCont = await evaluateStopHook(
      { cwd: repo, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      { dataDir, runReviewer: fakeReviewer },
    );
    assert.deepEqual(rCont, {});
    assert.equal(calls, 0);

    // Guard 4: non-normal termination -> zero calls
    const rCancel = await evaluateStopHook(
      { cwd: repo, terminationReason: 'USER_CANCELED', continuationActive: false },
      { dataDir, runReviewer: fakeReviewer },
    );
    assert.deepEqual(rCancel, {});
    assert.equal(calls, 0);

    // Active trigger with real edit -> calls reviewer and returns decision: "continue"
    const rBlock = await evaluateStopHook(
      { cwd: repo, terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { dataDir, runReviewer: fakeReviewer },
    );
    assert.equal(calls, 1);
    assert.equal(rBlock.decision, 'continue');
    assert.match(rBlock.reason, /Missing null guard/);

    // Guard 5: Same unchanged diff -> fingerprint deduplicated, zero extra calls!
    const rDedup = await evaluateStopHook(
      { cwd: repo, terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { dataDir, runReviewer: fakeReviewer },
    );
    assert.deepEqual(rDedup, {});
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
