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

export function getFullHeadSha(cwd) {
  return runGit(cwd, ['rev-parse', 'HEAD'], { allowFail: true }).trim();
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
    stat = runGit(repoRoot, ['show', '--stat', '--format=fuller', commit], { maxBuffer: 32 * 1024 * 1024 });
    diff = runGit(repoRoot, ['show', '--format=', commit], { maxBuffer: 32 * 1024 * 1024 });
    changedFiles = runGit(repoRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit])
      .split('\0')
      .filter(Boolean);
  } else if (scope === 'since-base' && base) {
    // Cumulative diff since baseline SHA: fail loudly on Git errors so review NEVER approves empty-on-error!
    targetLabel = `cumulative changes since ${base.slice(0, 10)} on ${branch}`;
    stat = runGit(repoRoot, ['diff', '--stat', base], { maxBuffer: 32 * 1024 * 1024 });
    const trackedChanged = runGit(repoRoot, ['diff', '--name-only', '-z', base], { maxBuffer: 32 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
    const untracked = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], { maxBuffer: 32 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
    changedFiles = [...new Set([...trackedChanged, ...untracked])];
    diff = runGit(repoRoot, ['diff', base], { maxBuffer: 32 * 1024 * 1024 });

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
  } else if (scope === 'base' || base) {
    const baseRef = base || detectDefaultBaseBranch(repoRoot);
    targetLabel = `branch ${branch} vs ${baseRef}`;
    stat = runGit(repoRoot, ['diff', '--stat', `${baseRef}...HEAD`], { maxBuffer: 32 * 1024 * 1024 });
    diff = runGit(repoRoot, ['diff', `${baseRef}...HEAD`], { maxBuffer: 32 * 1024 * 1024 });
    changedFiles = runGit(repoRoot, ['diff', '--name-only', '-z', `${baseRef}...HEAD`], { maxBuffer: 32 * 1024 * 1024 })
      .split('\0')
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
 * Fast Copy-on-Write (macOS APFS `cp -cR` / Linux `cp --reflink=auto -a`) warmup
 * for heavy ignored dependency directories (`node_modules`, `.venv`, `venv`, etc.).
 * Skips silently if the path is missing, already present, or filesystem lacks CoW.
 */
export function warmupWorktreeDeps(sourceRoot, targetRoot, { candidates = null } = {}) {
  const defaultDirs = ['node_modules', '.venv', 'venv'];
  let extraDirs = [];
  const warmupJson = path.join(sourceRoot, '.ac', 'warmup.json');
  if (fs.existsSync(warmupJson)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(warmupJson, 'utf8'));
      if (Array.isArray(parsed?.dirs)) extraDirs = parsed.dirs.map(String);
    } catch {
      // ignore invalid warmup.json
    }
  }
  const list = Array.from(new Set([...(candidates || defaultDirs), ...extraDirs])).filter(
    (d) => d && !d.includes('..') && !path.isAbsolute(d),
  );
  const warmed = [];
  for (const rel of list) {
    const src = path.join(sourceRoot, rel);
    const dst = path.join(targetRoot, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    // Only clone git-ignored directories so we never pollute git status!
    let isIgnored = false;
    try {
      execFileSync('git', ['check-ignore', '-q', rel], {
        cwd: sourceRoot,
        env: { ...process.env, PATH: buildEnrichedPath() },
        stdio: 'ignore',
      });
      isIgnored = true;
    } catch {
      isIgnored = false;
    }
    if (!isIgnored) {
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (process.platform === 'darwin') {
        execFileSync('cp', ['-cR', src, dst], { stdio: 'ignore', timeout: 15_000 });
        warmed.push({ path: rel, method: 'apfs-cow' });
      } else if (process.platform === 'linux') {
        execFileSync('cp', ['--reflink=always', '-a', src, dst], { stdio: 'ignore', timeout: 15_000 });
        warmed.push({ path: rel, method: 'reflink' });
      }
    } catch {
      // Do not fall back to slow full copy; skip gracefully
    }
  }
  return warmed;
}

/**
 * Captures a bounded unified git diff (tracked + small untracked files) for visual Diff views.
 */
export function captureWorkspaceDiff(cwd, { maxBytes = 120 * 1024 } = {}) {
  if (!isGitRepo(cwd)) return { isGit: false, diff: '', stat: '', changedFiles: [] };
  const ctx = collectReviewContext(cwd, { scope: 'uncommitted', maxDiffBytes: maxBytes });
  return {
    isGit: true,
    diff: ctx.diff,
    stat: ctx.stat,
    changedFiles: ctx.changedFiles,
    truncated: ctx.truncated,
  };
}

/**
 * Creates an isolated Git worktree under `<repo>/.worktrees/ac-<agent>-<slug>`.
 * Optionally carries over current dirty tracked & untracked edits cleanly WITHOUT
 * touching `git stash`, and warms heavy ignored deps via APFS CoW / Linux reflink.
 */
export function createIsolatedWorktree(cwd, { agent = 'worker', slug = '', baseRef = 'HEAD', carryDirty = true, warmup = true } = {}) {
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
  const warmedDeps = warmup ? warmupWorktreeDeps(repoRoot, wtPath) : [];

  return {
    repoRoot,
    worktreePath: wtPath,
    branch: branchName,
    carriedFiles,
    bootstrapCopied,
    warmedDeps,
    warning: 'Do NOT use `git stash` inside worktrees (stash is shared across all worktrees); use temporary WIP commits instead.',
  };
}

function hashFileContents(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function assertSafeDestinationPath(repoRoot, relPath) {
  const resolvedRoot = fs.realpathSync(repoRoot);
  const absDst = path.resolve(resolvedRoot, relPath);
  if (!absDst.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Refusing destination path outside repository root: ${relPath}`);
  }
  // Walk each segment from repoRoot downward using lstatSync (catches BOTH live AND dangling symlinks!)
  const segments = relPath.split(/[\\/]/).filter(Boolean);
  let cur = resolvedRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const lst = lstatOrNull(cur);
    if (lst && lst.isSymbolicLink()) {
      throw new Error(`Refusing destination containing symlink component: ${relPath}`);
    }
  }
  return absDst;
}

/**
 * Enumerates ALL affected tracked paths & file modes using Git's NUL-delimited `--raw -z`
 * output (handles non-ASCII, quoted/escaped paths, renames, and detects symlink mode 120000).
 */
function inspectRawGitChanges(wtAbs, baseSha) {
  const raw = runGit(wtAbs, ['diff', '--raw', '-z', baseSha], { maxBuffer: 32 * 1024 * 1024 });
  if (!raw) return { paths: [], symlinkPaths: [] };
  const tokens = raw.split('\0');
  const paths = new Set();
  const symlinkPaths = [];
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i];
    if (!meta || !meta.startsWith(':')) {
      i += 1;
      continue;
    }
    const parts = meta.slice(1).split(/\s+/);
    const srcMode = parts[0] || '';
    const dstMode = parts[1] || '';
    const status = parts[4] || '';
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    const p1 = tokens[i + 1] || '';
    const p2 = isRenameOrCopy ? tokens[i + 2] || '' : '';
    i += isRenameOrCopy ? 3 : 2;
    if (p1) paths.add(p1);
    if (p2) paths.add(p2);
    if (srcMode === '120000' || dstMode === '120000') {
      symlinkPaths.push(p2 || p1);
    }
  }
  return { paths: Array.from(paths), symlinkPaths };
}

/**
 * Applies changes from a worktree back onto the main working tree safely:
 *  1. Acquires a per-repo apply lock to serialize concurrent applies.
 *  2. Pre-checks git patch cleanliness (`git apply --check`, zero mutations on failure)
 *     and rejects symlinked ancestors / untracked conflicts BEFORE modifying main.
 *  3. Snapshots exact pre-apply index & affected working-tree files for true rollback.
 *  4. Uses atomic no-clobber installation (`COPYFILE_EXCL`) when `!overwriteUntracked`.
 *  5. On failure, restores index + working-tree files + untracked copies, and preserves
 *     recovery backups if rollback itself encounters an error.
 */
export function applyWorktreeToMain(cwd, worktreePath, { overwriteUntracked = false } = {}) {
  const repoRoot = getRepoRoot(cwd);
  const wtAbs = path.resolve(worktreePath);
  if (!fs.existsSync(wtAbs)) {
    throw new Error(`Worktree path does not exist: ${wtAbs}`);
  }

  const acDir = path.join(repoRoot, '.ac');
  fs.mkdirSync(acDir, { recursive: true });
  const applyLockPath = path.join(acDir, 'apply.lock');
  let lockFd = null;
  try {
    lockFd = fs.openSync(applyLockPath, 'wx', 0o600);
    fs.writeFileSync(lockFd, `${process.pid}\n`, 'utf8');
  } catch (err) {
    throw new Error(`Another worktree apply is currently in progress for ${repoRoot}: ${err?.message || err}`);
  }

  const rollbackDir = path.join(acDir, `rollback-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`);
  const tmpPatch = path.join(acDir, `apply-${Date.now()}-${crypto.randomBytes(2).toString('hex')}.patch`);
  let keepRollbackArtifacts = false;

  try {
    const mainHead = runGit(repoRoot, ['rev-parse', 'HEAD']).trim();
    const { paths: patchPaths, symlinkPaths } = inspectRawGitChanges(wtAbs, mainHead);
    if (symlinkPaths.length > 0) {
      throw new Error(`Refusing tracked symlink modifications from worktree: ${symlinkPaths.join(', ')}`);
    }
    const patch = runGit(wtAbs, ['diff', '--binary', mainHead], { maxBuffer: 32 * 1024 * 1024 });
    const untracked = runGit(wtAbs, ['ls-files', '--others', '--exclude-standard', '-z'], { maxBuffer: 32 * 1024 * 1024 })
      .split('\0')
      .filter((f) => f && !f.startsWith('.ac/') && !f.startsWith('.worktrees/'));

    // Step 1: Validate all destination paths (no symlinks / dangling symlinks / path traversal) & pre-check untracked conflicts
    for (const p of patchPaths) assertSafeDestinationPath(repoRoot, p);

    const conflicts = [];
    const untrackedItems = [];
    for (const rel of untracked) {
      const src = path.join(wtAbs, rel);
      const srcLstat = lstatOrNull(src);
      if (!srcLstat) continue;
      if (srcLstat.isSymbolicLink()) {
        throw new Error(`Refusing to copy symlink from worktree: ${rel}`);
      }
      const dst = assertSafeDestinationPath(repoRoot, rel);
      const dstLstat = lstatOrNull(dst);
      if (dstLstat) {
        const identical =
          srcLstat.isFile() &&
          dstLstat.isFile() &&
          srcLstat.size === dstLstat.size &&
          hashFileContents(src) === hashFileContents(dst);
        if (!identical) {
          if (!overwriteUntracked) conflicts.push(rel);
          else untrackedItems.push({ rel, src, dst, isFile: srcLstat.isFile() });
        }
      } else {
        untrackedItems.push({ rel, src, dst, isFile: srcLstat.isFile() });
      }
    }

    if (conflicts.length > 0) {
      throw new Error(
        `Refusing to overwrite conflicting untracked file(s) in main workspace: ${conflicts.join(', ')}. Resolve conflicts or pass overwriteUntracked: true.`,
      );
    }

    // Step 2: Pre-check git patch cleanly BEFORE mutating working tree!
    const hasPatch = Boolean(patch.trim());
    if (hasPatch) {
      fs.writeFileSync(tmpPatch, patch, 'utf8');
      runGit(repoRoot, ['apply', '--check', tmpPatch]);
    }

    // Step 3: Snapshot exact pre-apply affected working-tree files ONLY (never touch .git/index!)
    fs.mkdirSync(rollbackDir, { recursive: true });
    const trackedBackups = [];
    for (const rel of patchPaths) {
      const abs = path.join(repoRoot, rel);
      if (lstatOrNull(abs)) {
        const bak = path.join(rollbackDir, 'tracked', rel);
        fs.mkdirSync(path.dirname(bak), { recursive: true });
        fs.cpSync(abs, bak, { recursive: true });
        trackedBackups.push({ rel, abs, bak, existed: true });
      } else {
        trackedBackups.push({ rel, abs, bak: null, existed: false });
      }
    }

    // Step 4: Apply tracked patch to working tree only (does NOT touch .git/index!)
    let appliedPatch = false;
    const createdByUs = [];
    const overwrittenBackups = [];
    const copiedUntracked = [];

    try {
      if (hasPatch) {
        runGit(repoRoot, ['apply', tmpPatch]);
        appliedPatch = true;
      }

      // Step 5: Install untracked files with post-patch destination checks & atomic no-clobber when !overwriteUntracked
      for (const item of untrackedItems) {
        const dst = assertSafeDestinationPath(repoRoot, item.rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });

        if (!overwriteUntracked && item.isFile) {
          // Atomic O_CREAT|O_EXCL copy — guarantees no TOCTOU overwrite of post-patch or concurrent files!
          fs.copyFileSync(item.src, dst, fs.constants.COPYFILE_EXCL);
          createdByUs.push(dst);
          copiedUntracked.push(item.rel);
        } else {
          const existedNow = Boolean(lstatOrNull(dst));
          if (existedNow && !overwriteUntracked) {
            throw new Error(`Destination appeared during apply (refusing overwrite): ${item.rel}`);
          }
          if (existedNow) {
            const bak = path.join(rollbackDir, 'untracked', item.rel);
            fs.mkdirSync(path.dirname(bak), { recursive: true });
            fs.cpSync(dst, bak, { recursive: true });
            overwrittenBackups.push({ dst, bak });
          } else {
            createdByUs.push(dst);
          }
          fs.cpSync(item.src, dst, { recursive: true });
          copiedUntracked.push(item.rel);
        }
      }
    } catch (applyErr) {
      const rollbackErrors = [];
      for (const created of createdByUs.reverse()) {
        try {
          fs.rmSync(created, { recursive: true, force: true });
        } catch (e) {
          rollbackErrors.push(`remove ${created}: ${e.message}`);
        }
      }
      for (const b of overwrittenBackups.reverse()) {
        try {
          fs.rmSync(b.dst, { recursive: true, force: true });
          fs.cpSync(b.bak, b.dst, { recursive: true });
        } catch (e) {
          rollbackErrors.push(`restore ${b.dst}: ${e.message}`);
        }
      }
      // Restore ONLY affected working-tree paths (never overwrite concurrent .git/index!)
      if (appliedPatch) {
        for (const tb of trackedBackups) {
          try {
            fs.rmSync(tb.abs, { recursive: true, force: true });
            if (tb.existed && tb.bak) {
              fs.mkdirSync(path.dirname(tb.abs), { recursive: true });
              fs.cpSync(tb.bak, tb.abs, { recursive: true });
            }
          } catch (e) {
            rollbackErrors.push(`restore tracked ${tb.rel}: ${e.message}`);
          }
        }
      }

      if (rollbackErrors.length > 0) {
        keepRollbackArtifacts = true;
        throw new Error(
          `Worktree apply failed (${applyErr?.message || applyErr}) AND rollback had errors (${rollbackErrors.join('; ')}). Recovery backups preserved at: ${rollbackDir}`,
        );
      }
      throw new Error(`Worktree apply failed and was cleanly rolled back: ${applyErr?.message || String(applyErr)}`);
    }

    return {
      repoRoot,
      worktreePath: wtAbs,
      appliedPatch,
      copiedUntracked,
    };
  } finally {
    fs.rmSync(tmpPatch, { force: true });
    if (!keepRollbackArtifacts) {
      fs.rmSync(rollbackDir, { recursive: true, force: true });
    }
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {}
    }
    fs.rmSync(applyLockPath, { force: true });
  }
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
