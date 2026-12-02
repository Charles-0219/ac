import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkCommandSafety } from '../src/daemon/lib/env-auth.mjs';
import {
  applyWorktreeToMain,
  computeWorkspaceFingerprint,
  createIsolatedWorktree,
  listWorktrees,
  pruneWorktree,
} from '../src/daemon/lib/git.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test('Destructive command safety baseline blocks force push, dangerous rm, and out-of-workspace writes', () => {
  const ws = '/tmp/demo-project';
  assert.equal(checkCommandSafety('npm test', { cwd: ws }).safe, true);
  assert.equal(checkCommandSafety('git commit -m "wip"', { cwd: ws }).safe, true);

  assert.equal(checkCommandSafety('git push --force origin main', { cwd: ws }).safe, false);
  assert.equal(checkCommandSafety('git push -f origin feature', { cwd: ws }).safe, false);
  assert.equal(checkCommandSafety('rm -rf /', { cwd: ws }).safe, false);
  assert.equal(checkCommandSafety('rm -rf ~', { cwd: ws }).safe, false);
  assert.equal(checkCommandSafety('rm -rf *', { cwd: ws }).safe, false);
  assert.equal(checkCommandSafety('echo bad > /etc/hosts', { cwd: ws }).safe, false);
  assert.equal(checkCommandSafety('echo ok > /tmp/demo-project/out.txt', { cwd: ws }).safe, true);
});

test('Dirty-carrying isolated Git Worktree creation, apply-back, prune, and fingerprinting', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-git-wt-'));
  try {
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'ac@test.local']);
    git(repo, ['config', 'user.name', 'AC Tester']);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n.worktrees/\n.ac/\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    assert.equal(computeWorkspaceFingerprint(repo), 'clean');

    // Create dirty tracked edit, untracked file, and ignored .env
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'untracked note\n');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=123\n');

    const fp1 = computeWorkspaceFingerprint(repo);
    assert.notEqual(fp1, 'clean');
    assert.equal(computeWorkspaceFingerprint(repo), fp1);

    // Create isolated worktree carrying dirty edits + .env without touching git stash
    const wt = createIsolatedWorktree(repo, { agent: 'claude', slug: 'feat', carryDirty: true });
    assert.equal(fs.readFileSync(path.join(wt.worktreePath, 'app.js'), 'utf8'), 'export const v = 2;\n');
    assert.equal(fs.readFileSync(path.join(wt.worktreePath, 'notes.txt'), 'utf8'), 'untracked note\n');
    assert.equal(fs.readFileSync(path.join(wt.worktreePath, '.env'), 'utf8'), 'SECRET=123\n');

    // Make further edit inside worktree, reset main to HEAD, then apply worktree back to main
    fs.writeFileSync(path.join(wt.worktreePath, 'app.js'), 'export const v = 99;\n');
    fs.writeFileSync(path.join(wt.worktreePath, 'new-from-wt.js'), 'export const fresh = true;\n');
    git(repo, ['checkout', '--', 'app.js']);
    fs.rmSync(path.join(repo, 'notes.txt'), { force: true });

    const applied = applyWorktreeToMain(repo, wt.worktreePath);
    assert.equal(applied.appliedPatch, true);
    assert.equal(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), 'export const v = 99;\n');
    assert.equal(fs.readFileSync(path.join(repo, 'new-from-wt.js'), 'utf8'), 'export const fresh = true;\n');

    assert.equal(listWorktrees(repo).length, 2);
    const pruned = pruneWorktree(repo, wt.worktreePath, { deleteBranch: true, force: true });
    assert.equal(pruned.branchDeleted, true);
    assert.equal(listWorktrees(repo).length, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
