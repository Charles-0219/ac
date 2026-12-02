import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildEnrichedPath } from './env-auth.mjs';

function runGit(cwd, args, { allowFail = false, maxBuffer = 10 * 1024 * 1024 } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer,
      env: { ...process.env, PATH: buildEnrichedPath() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFail) return '';
    const stderr = err?.stderr ? String(err.stderr).trim() : err?.message || String(err);
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
  }
}

export function isGitRepo(cwd) {
  const out = runGit(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFail: true }).trim();
  return out === 'true';
}

export function getRepoRoot(cwd) {
  const out = runGit(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true }).trim();
  return out || path.resolve(cwd);
}

export function getCurrentBranch(cwd) {
  const out = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }).trim();
  return out || 'HEAD';
}

export function getHeadSha(cwd) {
  return runGit(cwd, ['rev-parse', '--short', 'HEAD'], { allowFail: true }).trim();
}

export function detectDefaultBaseBranch(cwd) {
  const sym = runGit(cwd, ['symbolic-ref', 'refs/remotes/origin/HEAD'], { allowFail: true }).trim();
  if (sym) {
    const parts = sym.split('/');
    return parts[parts.length - 1];
  }
  for (const candidate of ['main', 'master']) {
    const exists = runGit(cwd, ['rev-parse', '--verify', candidate], { allowFail: true }).trim();
    if (exists) return candidate;
  }
  return 'HEAD~1';
}

export function getStatusPorcelain(cwd) {
  return runGit(cwd, ['status', '--porcelain=v1'], { allowFail: true });
}

export function hasUncommittedChanges(cwd) {
  return getStatusPorcelain(cwd).trim().length > 0;
}

/**
 * Deterministic workspace change fingerprint used by Stop Review Gate so unchanged
 * or pure-conversation turns never re-invoke Codex.
 */
export function computeWorkspaceFingerprint(cwd) {
  if (!isGitRepo(cwd)) return 'non-git';
  const porcelain = getStatusPorcelain(cwd);
  if (!porcelain.trim()) return 'clean';
  const head = getHeadSha(cwd);
  const diff = runGit(cwd, ['diff', 'HEAD'], { allowFail: true });
  const hash = crypto.createHash('sha256');
  hash.update(head);
  hash.update('\n---\n');
  hash.update(porcelain);
  hash.update('\n---\n');
  hash.update(diff);

  // Include untracked file mtime + size + content hash (capped)
  const untracked = runGit(cwd, ['ls-files', '--others', '--exclude-standard'], { allowFail: true })
    .split(/\r?\n/)
    .filter(Boolean);
  for (const rel of untracked.slice(0, 60)) {
    const full = path.join(getRepoRoot(cwd), rel);
    try {
      const st = fs.statSync(full);
      hash.update(`\nU:${rel}:${st.size}:${st.mtimeMs}`);
      if (st.size <= 64 * 1024) {
        hash.update(fs.readFileSync(full));
      }
    } catch {
      // ignore vanished files
    }
  }
  return hash.digest('hex');
}

export function collectReviewContext(cwd, { scope = 'uncommitted', base = '', commit = '', maxDiffBytes = 120 * 1024 } = {}) {
  const repoRoot = getRepoRoot(cwd);
  const branch = getCurrentBranch(repoRoot);
  let targetLabel = '';
  let stat = '';
  let diff = '';
  let changedFiles = [];

  if (scope === 'commit' && commit) {
    targetLabel = `commit ${commit}`;
    stat = runGit(repoRoot, ['show', '--stat', '--format=fuller', commit], { allowFail: true });
    diff = runGit(repoRoot, ['show', '--format=', commit], { allowFail: true });
    changedFiles = runGit(repoRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit], { allowFail: true })
      .split(/\r?\n/)
      .filter(Boolean);
  } else if (scope === 'base' || base) {
    const baseRef = base || detectDefaultBaseBranch(repoRoot);
    targetLabel = `branch ${branch} vs ${baseRef}`;
    stat = runGit(repoRoot, ['diff', '--stat', `${baseRef}...HEAD`], { allowFail: true });
    diff = runGit(repoRoot, ['diff', `${baseRef}...HEAD`], { allowFail: true });
    changedFiles = runGit(repoRoot, ['diff', '--name-only', `${baseRef}...HEAD`], { allowFail: true })
      .split(/\r?\n/)
      .filter(Boolean);
  } else {
    targetLabel = `uncommitted changes on ${branch}`;
    const hasHead = Boolean(getHeadSha(repoRoot));
    stat = hasHead
      ? runGit(repoRoot, ['diff', '--stat', 'HEAD'], { allowFail: true })
      : runGit(repoRoot, ['status', '--short'], { allowFail: true });
    diff = hasHead
      ? runGit(repoRoot, ['diff', 'HEAD'], { allowFail: true })
      : runGit(repoRoot, ['diff', '--cached'], { allowFail: true });
    const trackedChanged = hasHead
      ? runGit(repoRoot, ['diff', '--name-only', 'HEAD'], { allowFail: true }).split(/\r?\n/).filter(Boolean)
      : [];
    const untracked = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard'], { allowFail: true })
      .split(/\r?\n/)
      .filter(Boolean);
    changedFiles = [...new Set([...trackedChanged, ...untracked])];

    // Append bounded snapshots of untracked files so reviewer sees newly created code
    let untrackedBlocks = '';
    for (const rel of untracked.slice(0, 20)) {
      const full = path.join(repoRoot, rel);
      try {
        const st = fs.statSync(full);
        if (st.size > 32 * 1024) {
          untrackedBlocks += `\n--- /dev/null\n+++ b/${rel} (untracked, ${st.size} bytes, omitted)\n`;
          continue;
        }
        const body = fs.readFileSync(full, 'utf8');
        const prefixed = body
          .split(/\r?\n/)
          .map((l) => `+${l}`)
          .join('\n');
        untrackedBlocks += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n${prefixed}\n`;
      } catch {
        // skip binary/unreadable
      }
    }
    diff = `${diff}${untrackedBlocks}`;
  }

  let truncated = false;
  if (Buffer.byteLength(diff, 'utf8') > maxDiffBytes) {
    diff = `${diff.slice(0, maxDiffBytes)}\n\n... [DIFF TRUNCATED AT ${maxDiffBytes} BYTES — inspect individual files directly] ...`;
    truncated = true;
  }

  return {
    repoRoot,
    branch,
    targetLabel,
    changedFiles,
    stat: stat.trim(),
    diff: diff.trim(),
    truncated,
    empty: changedFiles.length === 0 && !diff.trim(),
  };
}

/**
 * Lists all active git worktrees for a repository.
 */
export function listWorktrees(cwd) {
  const repoRoot = getRepoRoot(cwd);
  const raw = runGit(repoRoot, ['worktree', 'list', '--porcelain'], { allowFail: true });
  const entries = [];
  let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur) entries.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length).trim(), branch: '', head: '', isMain: false };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim();
    } else if (cur && line === 'detached') {
      cur.branch = 'DETACHED';
    }
  }
  if (cur) entries.push(cur);
  if (entries.length > 0) entries[0].isMain = true;
  return entries.map((e) => ({
    ...e,
    dirty: fs.existsSync(e.path) ? hasUncommittedChanges(e.path) : false,
  }));
}

function copyBootstrapFiles(sourceRoot, targetRoot) {
  const defaultIncludes = ['.env', '.env.local', '.env.development.local'];
  const includeFile = path.join(sourceRoot, '.worktreeinclude');
  const extras = fs.existsSync(includeFile)
    ? fs
        .readFileSync(includeFile, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    : [];
  const copied = [];
  for (const rel of new Set([...defaultIncludes, ...extras])) {
    const src = path.join(sourceRoot, rel);
    const dst = path.join(targetRoot, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
      copied.push(rel);
    } catch {
      // ignore copy errors for optional bootstrap files
    }
  }
  return copied;
}

/**
 * Creates an isolated Git worktree under `<repo>/.worktrees/ac-<agent>-<slug>`.
 * Optionally carries over current dirty tracked & untracked edits cleanly WITHOUT
 * touching `git stash` (avoiding the shared-stash cross-worktree corruption trap!).
 */
export function createIsolatedWorktree(cwd, { agent = 'worker', slug = '', baseRef = 'HEAD', carryDirty = true } = {}) {
  const repoRoot = getRepoRoot(cwd);
  if (!isGitRepo(repoRoot)) {
    throw new Error(`Not a git repository: ${repoRoot}`);
  }
  const safeAgent = String(agent || 'worker').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
  const safeSlug =
    String(slug || '')
      .replace(/[^a-zA-Z0-9_-]/g, '-')
      .toLowerCase() || crypto.randomBytes(3).toString('hex');
  const branchName = `ac/${safeAgent}/${safeSlug}`;
  const worktreesDir = path.join(repoRoot, '.worktrees');
  fs.mkdirSync(worktreesDir, { recursive: true });
  const wtPath = path.join(worktreesDir, `ac-${safeAgent}-${safeSlug}`);

  // Ensure HEAD exists (for fresh repos with 0 commits, fail gracefully with clear message)
  if (!getHeadSha(repoRoot)) {
    throw new Error('Cannot create git worktree in a repository with no commits yet. Create an initial commit first.');
  }

  runGit(repoRoot, ['worktree', 'add', '-b', branchName, wtPath, baseRef]);

  const carriedFiles = [];
  if (carryDirty) {
    // Copy tracked modified files (both staged and unstaged) directly
    const modified = runGit(repoRoot, ['diff', '--name-only', 'HEAD'], { allowFail: true })
      .split(/\r?\n/)
      .filter(Boolean);
    const untracked = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard'], { allowFail: true })
      .split(/\r?\n/)
      .filter(Boolean);

    for (const rel of new Set([...modified, ...untracked])) {
      if (rel.startsWith('.worktrees/') || rel.startsWith('.ac/')) continue;
      const src = path.join(repoRoot, rel);
      const dst = path.join(wtPath, rel);
      if (fs.existsSync(src)) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(src, dst, { recursive: true });
        carriedFiles.push(rel);
      } else if (fs.existsSync(dst)) {
        fs.rmSync(dst, { force: true });
        carriedFiles.push(`(deleted) ${rel}`);
      }
    }
  }

  const bootstrapCopied = copyBootstrapFiles(repoRoot, wtPath);

  return {
    repoRoot,
    worktreePath: wtPath,
    branch: branchName,
    carriedFiles,
    bootstrapCopied,
    warning: 'Do NOT use `git stash` inside worktrees (stash is shared across all worktrees); use temporary WIP commits instead.',
  };
}

/**
 * Applies changes from a worktree back onto the main working tree as a clean patch
 * (supports both committed branch diffs and uncommitted edits in the worktree).
 */
export function applyWorktreeToMain(cwd, worktreePath) {
  const repoRoot = getRepoRoot(cwd);
  const wtAbs = path.resolve(worktreePath);
  if (!fs.existsSync(wtAbs)) {
    throw new Error(`Worktree path does not exist: ${wtAbs}`);
  }
  const mainHead = runGit(repoRoot, ['rev-parse', 'HEAD']).trim();
  const patch = runGit(wtAbs, ['diff', mainHead], { allowFail: true });
  const untracked = runGit(wtAbs, ['ls-files', '--others', '--exclude-standard'], { allowFail: true })
    .split(/\r?\n/)
    .filter((f) => f && !f.startsWith('.ac/') && !f.startsWith('.worktrees/'));

  let appliedPatch = false;
  if (patch.trim()) {
    const tmpPatch = path.join(repoRoot, '.ac', `apply-${Date.now()}.patch`);
    fs.mkdirSync(path.dirname(tmpPatch), { recursive: true });
    fs.writeFileSync(tmpPatch, patch, 'utf8');
    try {
      runGit(repoRoot, ['apply', '--3way', tmpPatch]);
      appliedPatch = true;
    } finally {
      fs.rmSync(tmpPatch, { force: true });
    }
  }

  const copiedUntracked = [];
  for (const rel of untracked) {
    const src = path.join(wtAbs, rel);
    const dst = path.join(repoRoot, rel);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
      copiedUntracked.push(rel);
    }
  }

  return {
    repoRoot,
    worktreePath: wtAbs,
    appliedPatch,
    copiedUntracked,
  };
}

export function pruneWorktree(cwd, worktreePath, { deleteBranch = true, force = false } = {}) {
  const repoRoot = getRepoRoot(cwd);
  const wtAbs = path.resolve(worktreePath);
  const worktrees = listWorktrees(repoRoot);
  const target = worktrees.find((w) => path.resolve(w.path) === wtAbs);
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(wtAbs);
  runGit(repoRoot, args);

  let branchDeleted = false;
  if (deleteBranch && target?.branch && target.branch.startsWith('ac/')) {
    runGit(repoRoot, ['branch', force ? '-D' : '-d', target.branch], { allowFail: true });
    branchDeleted = true;
  }
  return { removed: wtAbs, branch: target?.branch || null, branchDeleted };
}
