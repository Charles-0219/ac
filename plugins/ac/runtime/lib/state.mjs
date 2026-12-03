import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_WORKSPACE_CONFIG = Object.freeze({
  reviewGateEnabled: false,
  maxAutoRounds: 4,
  oauthProtected: true,
  allowDestructiveInWorktree: false,
  defaultAutonomy: 'high', // 'high' | 'balanced' | 'gated'
  lastReviewedFingerprint: '',
  lastCodexSessionId: '',
  lastClaudeSessionId: '',
  activeWorkspaceCwd: '',
});

/**
 * Resolves the persistent data directory for AC (honoring PLUGIN_DATA / AC_DATA_DIR).
 */
export function resolveDataDir(overrideDir = '') {
  const raw =
    overrideDir ||
    process.env.AC_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    path.join(os.homedir(), '.ac-codex');
  fs.mkdirSync(raw, { recursive: true, mode: 0o700 });
  return raw;
}

export function workspaceKey(cwd) {
  let normalized = path.resolve(cwd || process.cwd());
  try {
    normalized = fs.realpathSync(normalized);
  } catch {
    // Keep resolved path when target doesn't exist yet
  }
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export function atomicWriteJson(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode });
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function getWorkspaceStatePath(cwd, dataDir = resolveDataDir()) {
  return path.join(dataDir, 'workspaces', `${workspaceKey(cwd)}.json`);
}

export function loadWorkspaceConfig(cwd, dataDir = resolveDataDir()) {
  const filePath = getWorkspaceStatePath(cwd, dataDir);
  const stored = readJsonSafe(filePath, {});
  return {
    ...DEFAULT_WORKSPACE_CONFIG,
    ...(stored && typeof stored === 'object' ? stored : {}),
    cwd: path.resolve(cwd || process.cwd()),
  };
}

export function saveWorkspaceConfig(cwd, patch, dataDir = resolveDataDir()) {
  const current = loadWorkspaceConfig(cwd, dataDir);
  const next = {
    ...current,
    ...patch,
    cwd: path.resolve(cwd || process.cwd()),
    updatedAt: new Date().toISOString(),
  };
  if (typeof next.maxAutoRounds === 'number') {
    next.maxAutoRounds = Math.max(1, Math.min(5, Math.round(next.maxAutoRounds)));
  }
  const filePath = getWorkspaceStatePath(cwd, dataDir);
  atomicWriteJson(filePath, next, 0o600);
  return next;
}

export function getDaemonDiscoveryPath(dataDir = resolveDataDir()) {
  return path.join(dataDir, 'daemon.json');
}

export function getLastWorkspacePath(dataDir = resolveDataDir()) {
  return path.join(dataDir, 'last-workspace.json');
}

export function isInternalPluginPath(dirPath, pluginRoot = '') {
  if (!dirPath) return false;
  const normalized = path.resolve(String(dirPath)).replace(/\\/g, '/');
  if (pluginRoot) {
    const normRoot = path.resolve(String(pluginRoot)).replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized === normRoot || normalized.startsWith(`${normRoot}/`)) return true;
  }
  return /(?:^|\/)\.gemini\/(?:config|antigravity\/builtin)\/plugins(?:\/|$)/.test(normalized);
}

export function saveLastWorkspaceCwd(cwd, dataDir = resolveDataDir(), { pluginRoot = '' } = {}) {
  if (!cwd) return '';
  const resolved = path.resolve(String(cwd));
  if (resolved === path.parse(resolved).root) return '';
  if (resolved.includes(`${path.sep}.worktrees${path.sep}`)) return '';
  if (isInternalPluginPath(resolved, pluginRoot)) return '';
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return '';
  } catch {
    return '';
  }
  atomicWriteJson(
    getLastWorkspacePath(dataDir),
    { cwd: resolved, updatedAt: new Date().toISOString() },
    0o600,
  );
  return resolved;
}

export function readLastWorkspaceCwd(dataDir = resolveDataDir(), { pluginRoot = '' } = {}) {
  const stored = readJsonSafe(getLastWorkspacePath(dataDir), null);
  const candidate = typeof stored?.cwd === 'string' ? stored.cwd.trim() : '';
  if (!candidate) return '';
  if (isInternalPluginPath(candidate, pluginRoot)) return '';
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    // ignore stale/inaccessible directory
  }
  return '';
}

export function writeDaemonInfo(info, dataDir = resolveDataDir()) {
  atomicWriteJson(getDaemonDiscoveryPath(dataDir), info, 0o600);
}

export function readDaemonInfo(dataDir = resolveDataDir()) {
  return readJsonSafe(getDaemonDiscoveryPath(dataDir), null);
}

export function getJobsDir(cwd, dataDir = resolveDataDir()) {
  const dir = path.join(dataDir, 'jobs', workspaceKey(cwd));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getTasksDir(cwd) {
  const dir = path.join(path.resolve(cwd || process.cwd()), '.ac', 'tasks');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getHandoffsDir(cwd) {
  const dir = path.join(path.resolve(cwd || process.cwd()), '.ac', 'handoffs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeHandoffFile(cwd, prefix, content) {
  const dir = getHandoffsDir(cwd);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const id = crypto.randomBytes(3).toString('hex');
  const safePrefix = String(prefix || 'handoff').replace(/[^a-zA-Z0-9_-]/g, '-');
  const filePath = path.join(dir, `${stamp}-${safePrefix}-${id}.md`);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}
