import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAutoOrchestration } from '../src/daemon/lib/orchestrator.mjs';
import { PtyManager } from '../src/daemon/lib/pty-manager.mjs';
import {
  attachPinnedSkillsToPrompt,
  discoverSkills,
  resolveSkills,
  stagePinnedSkills,
  validateSkillRef,
} from '../src/daemon/lib/skills.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PTY_BRIDGE = path.resolve(__dirname, '../plugins/ac/runtime/pty_bridge.py');

function tmpBase() {
  return fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
}

function writeSkill(dir, { name, description = 'Test skill', body = '# Instructions\nFollow this rule.\n', references = {}, withScript = false }) {
  fs.mkdirSync(dir, { recursive: true });
  const md = `---\nname: ${name}\ndescription: >-\n  ${description}\n---\n\n${body}`;
  fs.writeFileSync(path.join(dir, 'SKILL.md'), md, 'utf8');
  for (const [rel, content] of Object.entries(references)) {
    const dest = path.join(dir, 'references', rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
  if (withScript) {
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', 'utf8');
  }
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'ac@test.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'AC'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

test('Skills discovery enforces precedence, namespace disambiguation, disabled plugin filtering, symlink dedup, and path safety', () => {
  const root = fs.mkdtempSync(path.join(tmpBase(), 'ac-skills-test-'));
  const homeDir = path.join(root, 'home');
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  try {
    // 1. Workspace skill overrides user skill of the same short name
    writeSkill(path.join(workspace, '.agents', 'skills', 'code-style'), {
      name: 'code-style',
      body: '# Workspace Style\nUse tabs.\n',
    });
    writeSkill(path.join(homeDir, '.agents', 'skills', 'code-style'), {
      name: 'code-style',
      body: '# User Style\nUse spaces.\n',
    });

    // Symlink workspace .claude/skills -> .agents/skills must NOT cause duplicate ambiguity
    fs.mkdirSync(path.join(workspace, '.claude'), { recursive: true });
    fs.symlinkSync(path.join(workspace, '.agents', 'skills'), path.join(workspace, '.claude', 'skills'));

    // 2. Two enabled plugins with same short name -> requires qualified disambiguation
    const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
    fs.mkdirSync(path.join(pluginsDir, 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'alpha', 'plugin.json'), JSON.stringify({ name: 'alpha' }));
    writeSkill(path.join(pluginsDir, 'alpha', 'skills', 'design-kit'), {
      name: 'design-kit',
      body: '# Alpha Design Kit\n',
    });

    fs.mkdirSync(path.join(pluginsDir, 'demolab'), { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'demolab', 'plugin.json'), JSON.stringify({ name: 'demolab' }));
    writeSkill(path.join(pluginsDir, 'demolab', 'skills', 'design-kit'), {
      name: 'design-kit',
      body: '# Demolab Design Kit\nSee [tokens](./references/tokens.md) and [panel](sidecar://demo/).\n',
      references: { 'tokens.md': 'Primary color: #1d4ed8\n' },
      withScript: true,
    });

    // 3. Disabled plugin in config.json must be excluded
    fs.mkdirSync(path.join(pluginsDir, 'disabled-plug'), { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'disabled-plug', 'plugin.json'), JSON.stringify({ name: 'disabled-plug' }));
    writeSkill(path.join(pluginsDir, 'disabled-plug', 'skills', 'hidden-skill'), {
      name: 'hidden-skill',
      body: '# Disabled\n',
    });
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.gemini', 'config', 'config.json'),
      JSON.stringify({ plugins: { 'disabled-plug': { enabled: false } } }),
    );

    const all = discoverSkills(workspace, { homeDir });
    assert.ok(!all.some((s) => s.name === 'hidden-skill'), 'Disabled plugin skills must not be discovered');

    // Workspace precedence wins over user without ambiguity
    const [wsStyle] = resolveSkills(workspace, ['code-style'], { homeDir });
    assert.equal(wsStyle.qualifiedName, 'workspace/code-style');

    // Explicit user namespace selects user version
    const [userStyle] = resolveSkills(workspace, ['user/code-style'], { homeDir });
    assert.equal(userStyle.qualifiedName, 'user/code-style');

    // Same-tier plugin collision fails closed with clear qualified suggestions
    assert.throws(
      () => resolveSkills(workspace, ['design-kit'], { homeDir }),
      /Ambiguous skill "design-kit".*alpha\/design-kit.*demolab\/design-kit/,
    );

    // Qualified name resolves cleanly
    const [demoDesign] = resolveSkills(workspace, ['demolab/design-kit'], { homeDir });
    assert.equal(demoDesign.qualifiedName, 'demolab/design-kit');

    // Path traversal & invalid refs rejected
    for (const bad of ['../etc/passwd', '/etc/passwd', '~/secret', 'a\\b', 'a/b/c', '']) {
      assert.throws(() => validateSkillRef(bad), /Invalid skill reference|must not be empty/);
    }

    // Companion symlink escaping skill directory must NOT be copied
    const secretFile = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(secretFile, 'TOP_SECRET_VALUE', 'utf8');
    fs.symlinkSync(secretFile, path.join(pluginsDir, 'demolab', 'skills', 'design-kit', 'references', 'leak.md'));

    // Stage snapshot: copies SKILL.md + safe references/tokens.md, skips symlink escape, records advisories
    const [snap1] = stagePinnedSkills(workspace, [demoDesign]);
    assert.equal(snap1.reused, false);
    assert.ok(fs.existsSync(snap1.stagedSkillPath));
    assert.ok(fs.existsSync(path.join(snap1.bundleDir, 'references', 'tokens.md')));
    assert.ok(!fs.existsSync(path.join(snap1.bundleDir, 'references', 'leak.md')));
    assert.ok(snap1.advisories.some((a) => a.includes('sidecar://')));
    assert.ok(snap1.advisories.some((a) => a.includes('scripts/')));
    assert.ok(snap1.advisories.some((a) => a.includes('outside skill directory')));

    // Re-staging unchanged skill reuses identical hash snapshot
    const [snap2] = stagePinnedSkills(workspace, [demoDesign]);
    assert.equal(snap2.reused, true);
    assert.equal(snap2.hash, snap1.hash);

    // Mutating original SKILL.md leaves pinned snap1 immutable and yields a new hash on next pin
    fs.appendFileSync(demoDesign.skillFile, '\n## Updated Section\n', 'utf8');
    assert.ok(!fs.readFileSync(snap1.stagedSkillPath, 'utf8').includes('Updated Section'));
    const [snap3] = stagePinnedSkills(workspace, [demoDesign]);
    assert.notEqual(snap3.hash, snap1.hash);
    assert.ok(fs.readFileSync(snap3.stagedSkillPath, 'utf8').includes('Updated Section'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pinned skills integrate across PtyManager.injectPrompt, useWorktree orchestration (redacted reviewer), dual-worktree-race, and inline rescue', async () => {
  const root = fs.mkdtempSync(path.join(tmpBase(), 'ac-skills-e2e-'));
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  initGitRepo(repoDir);

  const pluginSkillDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'demolab', 'skills', 'frontend-pro');
  fs.mkdirSync(path.join(homeDir, '.gemini', 'config', 'plugins', 'demolab'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.gemini', 'config', 'plugins', 'demolab', 'plugin.json'),
    JSON.stringify({ name: 'demolab' }),
  );
  writeSkill(pluginSkillDir, {
    name: 'frontend-pro',
    body: '# Frontend Pro\nNever use transition: all.\n',
    references: { 'grid.md': '12-column architectural grid.\n' },
  });

  const mgr = new PtyManager({ ptyBridgePath: PTY_BRIDGE, dataDir });
  try {
    // 1. Live pane injectPrompt with skills stages snapshot into pane.cwd and embeds pointer in handoff
    mgr.spawnPane({
      paneId: 'skill-pane',
      agent: 'shell',
      cwd: repoDir,
      cmd: '/bin/sh',
      args: ['-c', 'sleep 3'],
    });
    const inj = mgr.injectPrompt('skill-pane', 'Redesign homepage', {
      skills: ['demolab/frontend-pro'],
      skillOptions: { homeDir },
    });
    assert.equal(inj.delivered, true);
    assert.equal(inj.pinnedSkills.length, 1);
    assert.equal(inj.pinnedSkills[0].qualifiedName, 'demolab/frontend-pro');
    assert.ok(inj.handoffFile && fs.existsSync(inj.handoffFile));
    const handoffText = fs.readFileSync(inj.handoffFile, 'utf8');
    assert.ok(handoffText.includes(inj.pinnedSkills[0].stagedSkillPath));
    assert.ok(handoffText.includes('Redesign homepage'));

    // 2. Single-writer orchestration with useWorktree stages pinned skill INSIDE the isolated worktree
    //    and passes compact reuse reference on round 2 without leaking skills to reviewer!
    const writerPrompts = [];
    let reviewerCalledWithSkill = false;
    const orch = await runAutoOrchestration({
      cwd: repoDir,
      goal: 'Redesign homepage UI component',
      strategy: 'claude-impl-codex-review',
      maxRounds: 2,
      useWorktree: true,
      skills: ['demolab/frontend-pro'],
      skillOptions: { homeDir },
      dataDir,
      runners: {
        execWriter: async ({ prompt, round, cwd }) => {
          writerPrompts.push({ round, prompt, cwd });
          // Verify snapshot is physically inside the isolated worktree cwd!
          const expectedSkillDir = path.join(cwd, '.ac', 'handoffs', 'skills');
          assert.ok(fs.existsSync(expectedSkillDir), 'Pinned skills must be staged inside isolated worktree');
          fs.writeFileSync(path.join(cwd, 'page.html'), `<h1>round ${round}</h1>\n`);
          return { ok: true, output: `round ${round} done`, sessionId: `s-${round}` };
        },
        execReviewer: async ({ round }) => {
          // Verify spec.md has raw spec only (skills are attached to writer, not leaked into spec)
          const specFile = fs.readFileSync(path.join(repoDir, '.ac', 'tasks', orchTaskDirGuess(repoDir), 'spec.md'), 'utf8');
          if (specFile.includes('Pinned Skills')) reviewerCalledWithSkill = true;
          if (round === 1) {
            return {
              ok: true,
              reviewer: 'codex',
              targetLabel: 'wt',
              review: {
                parsed: true,
                verdict: 'needs-attention',
                summary: 'Missing meta viewport',
                findings: [{ title: 'Viewport', severity: 'high', confidence: 95, file: 'page.html', line_start: 1, line_end: 1, body: 'Add viewport', recommendation: 'Add meta tag' }],
                next_steps: ['Fix viewport'],
              },
            };
          }
          return {
            ok: true,
            reviewer: 'codex',
            targetLabel: 'wt',
            review: { parsed: true, verdict: 'approve', summary: 'Clean', findings: [], next_steps: [] },
          };
        },
      },
    });
    assert.equal(orch.status, 'completed');
    assert.equal(orch.pinnedSkills.length, 1);
    assert.equal(reviewerCalledWithSkill, false);
    assert.ok(writerPrompts[0].prompt.includes('## Pinned Skills (Read Before Executing)'));
    assert.ok(writerPrompts[1].prompt.includes('## Pinned Skills (Reuse Existing Snapshots)'));
    assert.ok(orch.pinnedSkills[0].stagedSkillPath.startsWith(orch.worktree.worktreePath));

    // 3. Dual-worktree-race stages identical hash snapshots into BOTH Claude & Codex worktrees
    const racePrompts = {};
    const race = await runAutoOrchestration({
      cwd: repoDir,
      goal: 'Compare two frontend designs in dual-worktree-race',
      strategy: 'dual-worktree-race',
      skills: ['demolab/frontend-pro'],
      skillOptions: { homeDir },
      dataDir,
      runners: {
        runClaudeRace: async ({ prompt, cwd, pinnedSkills }) => {
          racePrompts.claude = { prompt, cwd, pinnedSkills };
          assert.ok(fs.existsSync(pinnedSkills[0].stagedSkillPath));
          return { ok: true, output: 'claude variant', sessionId: 'c1' };
        },
        runCodexRace: async ({ prompt, cwd, pinnedSkills }) => {
          racePrompts.codex = { prompt, cwd, pinnedSkills };
          assert.ok(fs.existsSync(pinnedSkills[0].stagedSkillPath));
          return { ok: true, output: 'codex variant', sessionId: 'x1' };
        },
        runJudge: async () => 'Claude & Codex both ran cleanly.',
      },
    });
    assert.equal(race.status, 'completed');
    assert.equal(racePrompts.claude.pinnedSkills[0].hash, racePrompts.codex.pinnedSkills[0].hash);
    assert.notEqual(racePrompts.claude.pinnedSkills[0].stagedSkillPath, racePrompts.codex.pinnedSkills[0].stagedSkillPath);
    assert.ok(racePrompts.claude.pinnedSkills[0].stagedSkillPath.startsWith(racePrompts.claude.cwd));
    assert.ok(racePrompts.codex.pinnedSkills[0].stagedSkillPath.startsWith(racePrompts.codex.cwd));

    // 4. attachPinnedSkillsToPrompt with inlineSkillBody embeds full SKILL.md for Codex --worktree rescue
    const attached = attachPinnedSkillsToPrompt(repoDir, 'Polish landing page', ['demolab/frontend-pro'], {
      inlineSkillBody: true,
      skillOptions: { homeDir },
    });
    assert.equal(attached.pinnedSkills.length, 1);
    assert.ok(attached.prompt.includes('<pinned-skill name="demolab/frontend-pro"'));
    assert.ok(attached.prompt.includes('Never use transition: all.'));
  } finally {
    mgr.shutdownAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function orchTaskDirGuess(repoDir) {
  const tasksDir = path.join(repoDir, '.ac', 'tasks');
  const names = fs.readdirSync(tasksDir).sort();
  return names[names.length - 1];
}
