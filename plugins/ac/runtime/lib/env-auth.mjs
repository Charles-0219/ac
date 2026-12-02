import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODEL_ALIASES = Object.freeze({
  spark: 'gpt-5.3-codex-spark',
});

export function resolveModelAlias(model) {
  if (!model) return '';
  const trimmed = String(model).trim();
  return MODEL_ALIASES[trimmed.toLowerCase()] || trimmed;
}

/**
 * Enriches PATH for macOS/Linux GUI-launched Antigravity processes so Homebrew,
 * npm global, pyenv, and user-local binaries (`claude`, `codex`, `python3`) resolve.
 */
export function buildEnrichedPath(basePath = process.env.PATH || '') {
  const home = os.homedir();
  const candidates = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.cargo', 'bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const existing = basePath.split(path.delimiter).filter(Boolean);
  const merged = [...existing];
  for (const dir of candidates) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  return merged.join(path.delimiter);
}

export function findBinary(name, overrideEnvVar = '') {
  if (overrideEnvVar && process.env[overrideEnvVar]) {
    const candidate = process.env[overrideEnvVar];
    if (fs.existsSync(candidate)) return candidate;
  }
  const enrichedPath = buildEnrichedPath();
  for (const dir of enrichedPath.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // keep searching
    }
  }
  return null;
}

export function probeBinaryVersion(binPath, args = ['--version']) {
  if (!binPath) return { installed: false, path: null, version: null };
  try {
    const out = execFileSync(binPath, args, {
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, PATH: buildEnrichedPath() },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const lines = out.split(/\r?\n/).filter((l) => !l.startsWith('WARNING:'));
    return { installed: true, path: binPath, version: lines[0] || out };
  } catch (err) {
    return {
      installed: true,
      path: binPath,
      version: null,
      error: err?.message || String(err),
    };
  }
}

export function detectEnvironment() {
  const claudeBin = findBinary('claude', 'AC_CLAUDE_BIN');
  const codexBin = findBinary('codex', 'AC_CODEX_BIN');
  const pythonBin = findBinary('python3', 'AC_PYTHON_BIN') || '/usr/bin/python3';
  const gitBin = findBinary('git');
  const tmuxBin = findBinary('tmux');

  const home = os.homedir();
  const hasCodexAuthFile = fs.existsSync(path.join(home, '.codex', 'auth.json'));
  const hasClaudeDir = fs.existsSync(path.join(home, '.claude'));
  const ambientApiKeys = {
    ANTHROPIC_API_KEY: Boolean(process.env.ANTHROPIC_API_KEY),
    OPENAI_API_KEY: Boolean(process.env.OPENAI_API_KEY),
  };

  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    claude: probeBinaryVersion(claudeBin),
    codex: probeBinaryVersion(codexBin),
    python3: probeBinaryVersion(pythonBin),
    git: probeBinaryVersion(gitBin),
    tmux: tmuxBin ? probeBinaryVersion(tmuxBin, ['-V']) : { installed: false, path: null, version: null },
    auth: {
      hasCodexAuthFile,
      hasClaudeDir,
      ambientApiKeys,
      oauthProtectionRecommended: true,
    },
  };
}

/**
 * Builds clean environment variables & unset list for managed PTY / CLI invocations.
 * Enforces OAuth subscription protection (stripping stray API keys) and 3-agent
 * hook recursion sentinels.
 */
export function buildAgentSpawnEnv({
  agent = 'shell',
  role = 'writer',
  oauthProtected = true,
  paneId = '',
  taskId = '',
  hookDepth = 1,
  daemonPort = 0,
  extraEnv = {},
} = {}) {
  // SECURITY: NEVER pass master daemonToken into managed PTY environments!
  // Per-pane scoped hook credentials are passed exclusively to hook callbacks.
  const env = {
    PATH: buildEnrichedPath(),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: process.env.LANG || 'en_US.UTF-8',
    AC_MANAGED: '1',
    AC_AGENT: agent,
    AC_ROLE: role,
    AC_HOOK_DEPTH: String(hookDepth),
    ...(paneId ? { AC_PANE_ID: paneId } : {}),
    ...(taskId ? { AC_TASK_ID: taskId } : {}),
    ...(daemonPort ? { AC_DAEMON_PORT: String(daemonPort) } : {}),
  };

  if (agent === 'claude') {
    // Eliminate Ink inline scrollback flicker and enable synchronized DEC 2026 output
    env.CLAUDE_CODE_NO_FLICKER = '1';
    env.CLAUDE_CODE_FORCE_SYNC_OUTPUT = '1';
  }

  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v !== undefined && v !== null) env[k] = String(v);
  }

  // Explicitly strip ALL daemon & Antigravity Sidecar/LS credentials from managed PTYs!
  const unsetEnv = [
    'AC_DAEMON_TOKEN',
    'ANTIGRAVITY_SIDECAR_UI_TOKEN',
    'SIDECAR_TOKEN',
    'ANTIGRAVITY_CSRF_TOKEN',
    'AC_DATA_DIR',
    'PLUGIN_DATA',
    'ANTIGRAVITY_EXECUTABLE_DATA_DIR',
  ];
  for (const k of unsetEnv) delete env[k];
  if (oauthProtected) {
    // Prevent ambient API keys from silently overriding ChatGPT/Claude OAuth subscriptions
    unsetEnv.push('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
    delete env.ANTHROPIC_API_KEY;
    delete env.OPENAI_API_KEY;
  }

  return { env, unsetEnv };
}

/**
 * Safety baseline confirmed by user:
 * Even in high-autonomy mode, block destructive commands (`git push --force`,
 * `rm -rf` root/home/broad globs, out-of-workspace writes) unless explicitly
 * allowed inside an isolated worktree.
 */
const DESTRUCTIVE_PATTERNS = [
  { id: 'git-force-push', re: /\bgit\s+push\b[^\n]*(--force\b|--force-with-lease\b|-f\b)/i, reason: 'Blocked destructive git force-push' },
  { id: 'git-hard-reset-origin', re: /\bgit\s+reset\s+--hard\b/i, reason: 'Blocked destructive git reset --hard' },
  { id: 'rm-rf-root-or-home', re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/(\s|$)|~|\/Users\b|\$HOME|\.\.\/)/i, reason: 'Blocked destructive recursive rm targeting root, home, or parent directory' },
  { id: 'rm-rf-wildcard', re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\*/i, reason: 'Blocked wildcard recursive rm -rf *' },
  { id: 'dd-or-mkfs', re: /\b(mkfs|dd\s+if=.*of=\/dev\/)/i, reason: 'Blocked raw disk write command' },
];

export function checkCommandSafety(commandText, { cwd = '', isIsolatedWorktree = false, allowDestructiveInWorktree = false } = {}) {
  const text = String(commandText || '');
  for (const rule of DESTRUCTIVE_PATTERNS) {
    if (rule.re.test(text)) {
      if (isIsolatedWorktree && allowDestructiveInWorktree && rule.id === 'git-hard-reset-origin') {
        continue;
      }
      return { safe: false, rule: rule.id, reason: rule.reason };
    }
  }

  // Detect explicit out-of-workspace absolute path write redirects (e.g., `> /etc/...` or `> /Users/other/...`)
  if (cwd) {
    const resolvedRoot = path.resolve(cwd);
    const redirMatches = text.matchAll(/(?:>|>>|\btee\s+(?:-a\s+)?)\s*(['"]?)(\/[^\s'"]+)\1/g);
    for (const m of redirMatches) {
      const target = path.resolve(m[2]);
      if (target.startsWith('/tmp/') || target === '/dev/null') continue;
      if (!target.startsWith(resolvedRoot + path.sep) && target !== resolvedRoot) {
        return {
          safe: false,
          rule: 'out-of-workspace-write',
          reason: `Blocked write outside workspace root (${resolvedRoot}): ${target}`,
        };
      }
    }
  }

  return { safe: true };
}

/**
 * Generates non-invasive inline `--settings` JSON for Claude Code so AC receives
 * SessionStart / Stop / Notification / PermissionRequest HTTP callbacks without
 * touching ~/.claude/settings.json.
 */
export function buildClaudeInlineHookSettings({ daemonPort, hookToken, paneId, workspaceCwd }) {
  if (!daemonPort || !hookToken) return null;
  const baseUrl = `http://127.0.0.1:${daemonPort}/api/hooks/claude?paneId=${encodeURIComponent(paneId)}&cwd=${encodeURIComponent(workspaceCwd || '')}`;
  const makeHttpHook = (eventName) => ({
    type: 'http',
    url: `${baseUrl}&event=${encodeURIComponent(eventName)}`,
    headers: {
      Authorization: `Bearer ${hookToken}`,
    },
    timeout: 5,
  });

  return JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [makeHttpHook('SessionStart')] }],
      Stop: [{ hooks: [makeHttpHook('Stop')] }],
      Notification: [{ hooks: [makeHttpHook('Notification')] }],
      PermissionRequest: [{ hooks: [makeHttpHook('PermissionRequest')] }],
    },
  });
}
