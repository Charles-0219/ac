#!/usr/bin/env node
/**
 * AC Hub MCP Server (Zero-Dependency JSON-RPC 2.0 over Stdio).
 *
 * Exposes:
 *  - SEP-1865 MCP App resource `ui://ac/workbench.html` (global full-page + aux_pane entrypoints)
 *  - Model-facing 3-way orchestration, dynamic routing, review, adversarial-review, rescue,
 *    worktree, live pane control, reactive wait, job management, and setup tools
 *  - App-only hidden PTY transport tools (`visibility: ["app"]`) for zero-token UI communication
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { callDaemon, ensureDaemon, probeRunningDaemon } from './lib/daemon-client.mjs';
import { detectEnvironment } from './lib/env-auth.mjs';
import {
  applyWorktreeToMain,
  createIsolatedWorktree,
  isGitRepo,
  listWorktrees,
  pruneWorktree,
} from './lib/git.mjs';
import { DispatchController } from './lib/dispatch-controller.mjs';
import {
  cancelJob,
  createJobRecord,
  listJobs,
  readJobResult,
  spawnBackgroundWorker,
} from './lib/jobs.mjs';
import {
  chooseDynamicStrategy,
  listOrchestrationTasks,
  runAutoOrchestration,
} from './lib/orchestrator.mjs';
import { renderReviewMarkdown } from './lib/prompts.mjs';
import {
  runAdversarialReview,
  runClaudeHeadless,
  runCodexExec,
  runCodexReview,
} from './lib/runners.mjs';
import {
  attachPinnedSkillsToPrompt,
  discoverSkills,
  resolveSkills,
} from './lib/skills.mjs';
import {
  isInternalPluginPath,
  loadWorkspaceConfig,
  readLastWorkspaceCwd,
  resolveDataDir,
  saveLastWorkspaceCwd,
  saveWorkspaceConfig,
  writeHandoffFile,
} from './lib/state.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const PROMPTS_DIR = path.join(PLUGIN_ROOT, 'prompts');
const SCHEMAS_DIR = path.join(PLUGIN_ROOT, 'schemas');
const CLI_PATH = path.join(PLUGIN_ROOT, 'runtime', 'cli.mjs');
const MONITOR_URI = 'ui://ac/monitor.html';
const APP_URI = 'ui://ac/workbench.html';

function parseArgFlag(prefix) {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return '';
}

const DATA_DIR = resolveDataDir(parseArgFlag('--data-dir=') || process.env.PLUGIN_DATA || '');
const controller = new DispatchController({
  dataDir: DATA_DIR,
  promptsDir: PROMPTS_DIR,
  schemasDir: SCHEMAS_DIR,
});

function isWorktreePath(p) {
  return String(p || '').includes(`${path.sep}.worktrees${path.sep}`);
}

// MCP Client Roots discovery (allows AC Workbench to know the real Antigravity workspace automatically)
let clientSupportsRoots = false;
let cachedClientRoot = '';
let nextServerReqId = 1;
const pendingClientRequests = new Map();

function sendServerRequest(method, params = {}, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const id = `ac-srv-${nextServerReqId++}`;
    const timer = setTimeout(() => {
      pendingClientRequests.delete(id);
      resolve(null);
    }, timeoutMs);
    if (timer?.unref) timer.unref();
    pendingClientRequests.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg?.result ?? null);
    });
    try {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    } catch {
      clearTimeout(timer);
      pendingClientRequests.delete(id);
      resolve(null);
    }
  });
}

async function refreshClientRoots() {
  if (!clientSupportsRoots) return cachedClientRoot;
  const result = await sendServerRequest('roots/list', {});
  const roots = Array.isArray(result?.roots) ? result.roots : [];
  for (const r of roots) {
    const uri = typeof r?.uri === 'string' ? r.uri : '';
    if (!uri.startsWith('file://')) continue;
    try {
      const dir = path.resolve(fileURLToPath(uri));
      if (isInternalPluginPath(dir, PLUGIN_ROOT) || isWorktreePath(dir)) continue;
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        cachedClientRoot = dir;
        saveLastWorkspaceCwd(dir, DATA_DIR, { pluginRoot: PLUGIN_ROOT });
        return cachedClientRoot;
      }
    } catch {
      // ignore invalid URI
    }
  }
  return cachedClientRoot;
}

function defaultCwd(args) {
  if (args?.cwd) {
    const raw = String(args.cwd).trim();
    const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    const resolved = path.resolve(expanded);
    if (!isInternalPluginPath(resolved, PLUGIN_ROOT)) {
      if (!isWorktreePath(resolved)) saveLastWorkspaceCwd(resolved, DATA_DIR, { pluginRoot: PLUGIN_ROOT });
      return resolved;
    }
  }
  if (cachedClientRoot) return cachedClientRoot;
  if (process.env.AC_DEFAULT_CWD) return path.resolve(process.env.AC_DEFAULT_CWD);
  const persisted = readLastWorkspaceCwd(DATA_DIR, { pluginRoot: PLUGIN_ROOT });
  if (persisted) return persisted;
  const procCwd = path.resolve(process.cwd());
  if (!isInternalPluginPath(procCwd, PLUGIN_ROOT)) return procCwd;
  return os.homedir();
}

async function resolveEffectiveCwd(args) {
  if (args?.cwd && !isInternalPluginPath(args.cwd, PLUGIN_ROOT)) {
    return defaultCwd(args);
  }
  if (clientSupportsRoots && !cachedClientRoot) {
    await refreshClientRoots();
  }
  return defaultCwd(args);
}

const TOOLS = [
  {
    name: 'ac_open_panel',
    title: 'AC Monitor',
    description:
      'Open or focus the visual AC Monitor dashboard (live sticky progress bar, streaming commands & syntax-highlighted diffs, inline review comments, official 5h/7d Codex quota ring, mid-turn Steer/reply, and quick Terminal switch).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional workspace directory path.' },
        runId: { type: 'string', description: 'Optional specific runId to focus in the monitor.' },
        autoSpawnPair: {
          type: 'boolean',
          description: 'If true, also ensure Claude Code + Codex live PTY panes are spawned in background.',
        },
      },
    },
    _meta: {
      ui: { resourceUri: MONITOR_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'AC Monitor' },
          { type: 'global', title: 'AC Monitor' },
        ],
      },
    },
  },
  {
    name: 'ac_open_terminal',
    title: 'AC Terminal',
    description:
      'Open or focus the native interactive BSP Terminal workbench (live xterm.js Codex TUI + Claude Code TUI + Shell with keyboard takeover).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional workspace directory path.' },
        autoSpawnPair: {
          type: 'boolean',
          description: 'If true and no panes are open yet, spawn Claude Code (writer) + Codex (read-only) panes automatically.',
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'AC Terminal' },
          { type: 'global', title: 'AC Terminal' },
        ],
      },
    },
  },
  {
    name: 'ac_dispatch',
    title: 'AC Visual Dispatch (Codex App-Server / Claude / 3-Way)',
    description:
      'Dispatch a coding, debugging, or analysis task to Codex (via official `codex app-server --stdio` with live progress, mid-turn steering, and interactive approvals), Claude Code, or 3-way Orchestration. Streams real-time commands, diffs, and progress into AC Monitor.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        cwd: { type: 'string' },
        prompt: { type: 'string', description: 'Detailed task instruction or specification.' },
        title: { type: 'string', description: 'Short human-friendly title shown in AC Monitor.' },
        executor: {
          type: 'string',
          enum: ['codex', 'claude', 'auto'],
          description: 'Target executor (defaults to AC Monitor top-bar selection).',
        },
        sandbox: {
          type: 'string',
          enum: ['workspace-write', 'read-only', 'danger-full-access'],
          description: 'Execution sandbox policy (default: workspace-write).',
        },
        approvalPolicy: {
          type: 'string',
          enum: ['never', 'on-request'],
          description: 'Codex approval policy (default: never, or on-request to confirm commands in panel).',
        },
        model: { type: 'string', description: 'Optional model override (empty inherits panel/CLI default).' },
        effort: {
          type: 'string',
          enum: ['inherit', 'auto', 'low', 'medium', 'high', 'xhigh'],
          description: 'Reasoning effort override (omit or "inherit" to respect ~/.codex/config.toml).',
        },
        speed: {
          type: 'string',
          enum: ['inherit', 'fast', 'standard'],
          description: 'Codex Fast speed tier toggle.',
        },
        worktree: { type: 'boolean', description: 'Force isolated Git worktree (with APFS CoW warmup).' },
        skills: { type: 'array', items: { type: 'string' } },
        resume: { type: 'boolean', description: 'Continue the latest thread in this workspace.' },
        sessionId: { type: 'string', description: 'Explicit Codex threadId or Claude sessionId to resume.' },
        fresh: { type: 'boolean', description: 'Start a fresh thread.' },
        ephemeral: { type: 'boolean', description: 'Keep Codex thread ephemeral so Desktop history stays clean.' },
        background: { type: 'boolean', description: 'Return immediately with runId while streaming in AC Monitor.' },
        syncWaitSec: { type: 'integer', minimum: 0, maximum: 150, description: 'Max seconds to wait synchronously before seamless background handoff (default 120).' },
        clientRequestId: { type: 'string', description: 'Optional idempotency key to prevent duplicate dispatch on retries.' },
        localImages: { type: 'array', items: { type: 'string' }, description: 'Optional local image file paths for Codex multimodal input.' },
      },
    },
  },
  {
    name: 'ac_steer',
    title: 'Steer Active Codex Turn or Continue Run',
    description:
      'Inject mid-turn guidance (`turn/steer`) into a running Codex task without restarting it, or seamlessly reply & continue a completed run in the same thread/worktree.',
    inputSchema: {
      type: 'object',
      required: ['runId', 'text'],
      properties: {
        runId: { type: 'string' },
        text: { type: 'string' },
      },
    },
  },
  {
    name: 'ac_reply',
    title: 'Answer Pending Codex Approval or Question',
    description:
      'Respond to a pending Codex command/file approval or `requestUserInput` question surfaced by an active `codex app-server` turn.',
    inputSchema: {
      type: 'object',
      required: ['runId', 'interactionId'],
      properties: {
        runId: { type: 'string' },
        interactionId: { type: 'string' },
        decision: { type: 'string', enum: ['accept', 'acceptForSession', 'decline', 'cancel'] },
        text: { type: 'string' },
        answers: { type: 'object' },
      },
    },
  },
  {
    name: 'ac_setup',
    title: 'AC Setup & Diagnostics',
    description:
      'Inspect local Claude Code / Codex / Python / OAuth readiness and manage workspace AC settings (reviewGateEnabled, oauthProtected, maxAutoRounds, allowDestructiveInWorktree).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        action: {
          type: 'string',
          enum: ['status', 'enable-review-gate', 'disable-review-gate', 'configure'],
          description: 'Action to perform (default: status).',
        },
        oauthProtected: { type: 'boolean' },
        maxAutoRounds: { type: 'integer', minimum: 1, maximum: 5 },
        allowDestructiveInWorktree: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ac_orchestrate',
    title: 'AC Dynamic 3-Way Orchestrator',
    description:
      'Run a high-autonomy AGY-led 3-way pipeline (Plan → Impl → Redacted Adversarial Review → Auto-Repair up to maxAutoRounds, or Dual-Worktree Race). Dynamically routes work across Claude Code and Codex.',
    inputSchema: {
      type: 'object',
      required: ['goal'],
      properties: {
        cwd: { type: 'string' },
        goal: { type: 'string', description: 'Clear task goal and acceptance criteria.' },
        spec: { type: 'string', description: 'Optional detailed markdown spec.' },
        strategy: {
          type: 'string',
          enum: ['auto', 'claude-impl-codex-review', 'codex-impl-claude-review', 'dual-worktree-race'],
          description: 'Routing strategy (default: auto dynamic routing).',
        },
        focus: { type: 'string', description: 'Optional adversarial review focus area.' },
        maxRounds: { type: 'integer', minimum: 1, maximum: 5, description: 'Max auto-repair rounds (default: workspace maxAutoRounds, 4).' },
        useWorktree: { type: 'boolean', description: 'Run writer inside an isolated dirty-carrying Git worktree.' },
        skills: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional Skill names or qualified names (e.g. ["demolab/gemini-frontend-design"]) pinned as snapshots for the implementer.',
        },
        model: { type: 'string' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
        background: { type: 'boolean', description: 'Run asynchronously as a tracked background job.' },
      },
    },
  },
  {
    name: 'ac_review',
    title: 'AC Read-Only Code Review',
    description: 'Run a standard read-only Codex code review against uncommitted changes, a base branch, or a specific commit.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        scope: { type: 'string', enum: ['uncommitted', 'base', 'commit'] },
        base: { type: 'string' },
        commit: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        background: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ac_adversarial_review',
    title: 'AC Adversarial Review',
    description:
      'Run a steerable, Redacted (author rationale stripped), read-only adversarial review with strict JSON schema findings using Codex (default) or Claude Code.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        reviewer: { type: 'string', enum: ['codex', 'claude'], description: 'Reviewer engine (default: codex).' },
        scope: { type: 'string', enum: ['uncommitted', 'base', 'commit'] },
        base: { type: 'string' },
        commit: { type: 'string' },
        focus: { type: 'string', description: 'Specific attack surface or risk area to challenge.' },
        specContext: { type: 'string', description: 'Raw acceptance criteria/spec (do NOT pass implementer rationale).' },
        model: { type: 'string' },
        effort: { type: 'string' },
        background: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ac_rescue',
    title: 'AC Rescue / Task Delegation',
    description:
      'Delegate a hard bug investigation, refactor, or bounded coding task to Codex (default) or Claude Code, with sandbox, worktree, model (`spark` alias supported), effort, resume, and background controls.',
    inputSchema: {
      type: 'object',
      required: ['task'],
      properties: {
        cwd: { type: 'string' },
        agent: { type: 'string', enum: ['codex', 'claude'] },
        task: { type: 'string' },
        sandbox: { type: 'string', enum: ['workspace-write', 'read-only'] },
        worktree: { type: 'boolean' },
        skills: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional Skill names or qualified names (e.g. ["demolab/gemini-frontend-design"]) pinned as snapshots for this task.',
        },
        resume: { type: 'boolean' },
        sessionId: { type: 'string' },
        fresh: { type: 'boolean' },
        model: { type: 'string' },
        effort: { type: 'string' },
        background: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ac_pane_spawn',
    title: 'Spawn Live TUI Pane',
    description: 'Spawn a live interactive Claude Code TUI, Codex TUI, or Shell pane inside the persistent AC daemon.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        agent: { type: 'string', enum: ['claude', 'codex', 'shell'] },
        role: { type: 'string', enum: ['writer', 'reviewer', 'shell'] },
        sandbox: { type: 'string', enum: ['workspace-write', 'read-only'] },
        title: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        resumeSessionId: { type: 'string' },
        worktree: { type: 'boolean' },
        oauthProtected: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ac_pane_send',
    title: 'Inject Prompt into Live TUI Pane',
    description:
      'Safely inject a prompt into a running Claude/Codex TUI pane using Bracketed Paste and automatic `.ac/handoffs/` file-pointer indirection. Respects human takeover & active-typing locks.',
    inputSchema: {
      type: 'object',
      required: ['paneId', 'prompt'],
      properties: {
        paneId: { type: 'string' },
        prompt: { type: 'string' },
        skills: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional Skill names or qualified names (e.g. ["demolab/gemini-frontend-design"]) pinned into `.ac/handoffs/skills/` for this turn.',
        },
        stageOnly: { type: 'boolean', description: 'Paste into TUI composer without pressing Enter.' },
        force: { type: 'boolean', description: 'Bypass draft-safety queue (use sparingly).' },
      },
    },
  },
  {
    name: 'ac_pane_read',
    title: 'Read Clean Screen & Transcript of Live Pane',
    description: 'Read clean ANSI-free text from the real @xterm/headless VT screen buffer plus structured JSONL last assistant message.',
    inputSchema: {
      type: 'object',
      required: ['paneId'],
      properties: {
        paneId: { type: 'string' },
        maxLines: { type: 'integer', minimum: 10, maximum: 200 },
      },
    },
  },
  {
    name: 'ac_pane_close',
    title: 'Hide or Close Live Pane',
    description: 'Hide a pane (keeping background PTY alive) or terminate and remove it.',
    inputSchema: {
      type: 'object',
      required: ['paneId'],
      properties: {
        paneId: { type: 'string' },
        keepHidden: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ac_wait_event',
    title: 'Reactive Wait for Live Panes',
    description:
      'Zero-polling wait until any tracked live pane finishes a turn, requests approval, errors, exits, triggers human takeover, or hits the 25s stall watchdog.',
    inputSchema: {
      type: 'object',
      properties: {
        paneIds: { type: 'array', items: { type: 'string' } },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        stallThresholdMs: { type: 'integer', minimum: 5000, maximum: 180000 },
      },
    },
  },
  {
    name: 'ac_worktree_manage',
    title: 'Manage Isolated Git Worktrees',
    description: 'List, create (carrying current dirty edits cleanly without git stash), apply back to main, or prune AC Git worktrees.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        cwd: { type: 'string' },
        action: { type: 'string', enum: ['list', 'create', 'apply', 'prune'] },
        agent: { type: 'string' },
        slug: { type: 'string' },
        carryDirty: { type: 'boolean' },
        worktreePath: { type: 'string' },
        overwriteUntracked: { type: 'boolean', description: 'Allow overwriting conflicting untracked files on main when applying a worktree.' },
        deleteBranch: { type: 'boolean' },
        force: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ac_job_status',
    title: 'AC Background Job Status',
    description: 'List running and recent background AC jobs for the workspace, or inspect one specific jobId.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        jobId: { type: 'string' },
      },
    },
  },
  {
    name: 'ac_job_result',
    title: 'AC Background Job Result',
    description: 'Fetch the final structured result, markdown report, and resumable CLI session command for a finished job.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        jobId: { type: 'string' },
      },
    },
  },
  {
    name: 'ac_job_cancel',
    title: 'Cancel Background AC Job',
    description: 'Gracefully terminate a running background AC job.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        jobId: { type: 'string' },
      },
    },
  },
  // --- App-Only Hidden Monitor Tools (zero LLM context token bloat!) ---
  {
    name: 'ac_app_snapshot',
    description: 'Internal app-only visual monitor incremental state snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        activeRunId: { type: 'string' },
        sinceSeq: { type: 'integer' },
        includeAllProjects: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'ac_app_quota',
    description: 'Internal app-only official Codex 5h/7d rate limit reader (`account/rateLimits/read`).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        force: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'ac_app_models',
    description: 'Internal app-only live Codex model catalog reader (`model/list`).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        force: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'ac_app_settings',
    description: 'Internal app-only monitor settings getter/setter.',
    inputSchema: {
      type: 'object',
      properties: {
        patch: { type: 'object' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'ac_app_action',
    description: 'Internal app-only monitor interactive command dispatcher (steer, answer, cancel, diff review, rework, telemetry, health).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string' },
        cwd: { type: 'string' },
        runId: { type: 'string' },
        interactionId: { type: 'string' },
        text: { type: 'string' },
        decision: { type: 'string' },
        answers: { type: 'object' },
        filePath: { type: 'string' },
        line: { type: 'integer' },
        side: { type: 'string' },
        commentId: { type: 'string' },
        extraNote: { type: 'string' },
        windowAction: { type: 'string' },
        executor: { type: 'string' },
        sandbox: { type: 'string' },
        worktree: { type: 'boolean' },
        strategy: { type: 'string' },
        days: { type: 'integer' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  // --- App-Only Hidden Tools (zero LLM context token bloat!) ---
  {
    name: 'ac_pty_bootstrap',
    description: 'Internal app-only bootstrap RPC.',
    inputSchema: { type: 'object', properties: { cwd: { type: 'string' } } },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'ac_pty_poll',
    description: 'Internal app-only multiplexed long-poll RPC.',
    inputSchema: {
      type: 'object',
      properties: {
        sinceSeq: { type: 'integer' },
        eventSeq: { type: 'integer' },
        paneCursors: { type: 'object' },
        paneIds: { type: 'array', items: { type: 'string' } },
        maxWaitMs: { type: 'integer' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'ac_pty_write',
    description: 'Internal app-only coalesced PTY input writer.',
    inputSchema: {
      type: 'object',
      required: ['paneId', 'dataB64'],
      properties: {
        paneId: { type: 'string' },
        dataB64: { type: 'string' },
        isHuman: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'ac_pty_resize',
    description: 'Internal app-only PTY resize RPC.',
    inputSchema: {
      type: 'object',
      required: ['paneId', 'cols', 'rows'],
      properties: {
        paneId: { type: 'string' },
        cols: { type: 'integer' },
        rows: { type: 'integer' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'ac_pty_control',
    description: 'Internal app-only control RPC (takeover, config, image upload, handoff).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string' },
        paneId: { type: 'string' },
        enabled: { type: 'boolean' },
        cwd: { type: 'string' },
        ext: { type: 'string' },
        dataB64: { type: 'string' },
        prefix: { type: 'string' },
        content: { type: 'string' },
        oauthProtected: { type: 'boolean' },
        reviewGateEnabled: { type: 'boolean' },
        maxAutoRounds: { type: 'integer' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

async function getResourceMetadata({ allowSpawn = false } = {}) {
  let daemon = await probeRunningDaemon(DATA_DIR);
  if (allowSpawn && (!daemon || daemon.legacy)) {
    try {
      daemon = await ensureDaemon({ pluginRoot: PLUGIN_ROOT, dataDir: DATA_DIR });
    } catch {
      daemon = null;
    }
  }
  const connectDomains = daemon?.port
    ? [`ws://127.0.0.1:${daemon.port}`, `http://127.0.0.1:${daemon.port}`]
    : [];
  return {
    ui: {
      prefersBorder: false,
      csp: {
        connectDomains,
        resourceDomains: [],
        frameDomains: [],
        baseUriDomains: [],
      },
    },
  };
}

function textResult(text, structured = null, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: String(text) }],
    ...(structured !== null ? { structuredContent: structured } : {}),
  };
}

async function executeTool(name, args = {}) {
  if (name === 'ac_app_snapshot') {
    const snap = controller.store.getSnapshot({
      cwd: args.cwd || defaultCwd(),
      activeRunId: args.activeRunId || '',
      sinceSeq: Number(args.sinceSeq || 0),
      includeAllProjects: args.includeAllProjects !== false,
    });
    return textResult('snapshot', { ...snap, codexConfig: controller.codex.getCachedConfigSummary() }, false);
  }

  const cwd = await resolveEffectiveCwd(args);

  if (name === 'ac_open_panel') {
    const snap = controller.store.getSnapshot({ cwd, activeRunId: args.runId || '', includeAllProjects: true });
    let paneCount = 0;
    if (args.autoSpawnPair) {
      try {
        const res = await callDaemon({
          pluginRoot: PLUGIN_ROOT,
          dataDir: DATA_DIR,
          method: 'GET',
          pathname: `/api/bootstrap?cwd=${encodeURIComponent(cwd)}`,
        });
        paneCount = (res.data?.panes || []).length;
        if (paneCount === 0) {
          await callDaemon({
            pluginRoot: PLUGIN_ROOT,
            dataDir: DATA_DIR,
            method: 'POST',
            pathname: '/api/panes/spawn',
            body: { agent: 'claude', role: 'writer', sandbox: 'workspace-write', cwd },
          });
          await callDaemon({
            pluginRoot: PLUGIN_ROOT,
            dataDir: DATA_DIR,
            method: 'POST',
            pathname: '/api/panes/spawn',
            body: { agent: 'codex', role: 'reviewer', sandbox: 'read-only', cwd },
          });
          paneCount = 2;
        }
      } catch {
        // daemon optional for monitor-only view
      }
    }
    const activeCount = (snap.runs || []).filter((r) => ['queued', 'connecting', 'running', 'waiting_user'].includes(r.status)).length;
    return textResult(
      `AC Monitor is active for workspace \`${cwd}\` (${activeCount} active run(s), ${snap.runs?.length || 0} recent).`,
      { ok: true, cwd, runId: args.runId || snap.activeRun?.runId || '', activeCount, paneCount },
    );
  }

  if (name === 'ac_open_terminal') {
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'GET',
      pathname: `/api/bootstrap?cwd=${encodeURIComponent(cwd)}`,
    });
    let paneCount = (res.data?.panes || []).length;
    if (args.autoSpawnPair && paneCount === 0) {
      await callDaemon({
        pluginRoot: PLUGIN_ROOT,
        dataDir: DATA_DIR,
        method: 'POST',
        pathname: '/api/panes/spawn',
        body: { agent: 'claude', role: 'writer', sandbox: 'workspace-write', cwd },
      });
      await callDaemon({
        pluginRoot: PLUGIN_ROOT,
        dataDir: DATA_DIR,
        method: 'POST',
        pathname: '/api/panes/spawn',
        body: { agent: 'codex', role: 'reviewer', sandbox: 'read-only', cwd },
      });
      paneCount = 2;
    }
    return textResult(
      `AC Terminal (BSP) is active on daemon port ${res.daemon.port} (${paneCount} live pane(s)) for workspace \`${cwd}\`.`,
      { ok: true, cwd, paneCount },
    );
  }

  if (name === 'ac_dispatch') {
    const out = await controller.dispatch({
      cwd,
      prompt: args.prompt,
      title: args.title || '',
      executor: args.executor || '',
      kind: 'dispatch',
      sandbox: args.sandbox || '',
      approvalPolicy: args.approvalPolicy || '',
      model: args.model || '',
      effort: args.effort || '',
      speed: args.speed || '',
      worktree: Boolean(args.worktree),
      skills: Array.isArray(args.skills) ? args.skills : [],
      resume: Boolean(args.resume),
      sessionId: args.sessionId || '',
      fresh: Boolean(args.fresh),
      ephemeral: args.ephemeral,
      background: Boolean(args.background),
      syncWaitSec: args.syncWaitSec,
      clientRequestId: args.clientRequestId || '',
      localImages: Array.isArray(args.localImages) ? args.localImages : [],
    });
    if (out.deduplicated) {
      return textResult(
        `Deduplicated request (${out.dedupReason}) — tracking existing run \`${out.runId}\` (status: **${out.status}**).`,
        out,
        false,
      );
    }
    if (out.background || out.handoff) {
      return textResult(
        `Run \`${out.runId}\` is **${out.status}** in AC Monitor${out.threadId ? ` (thread \`${out.threadId}\`)` : ''}. Track with \`ac_job_status(jobId="${out.runId}")\`, steer mid-turn with \`ac_steer\`, or watch live in AC Monitor.`,
        out,
        false,
      );
    }
    const filesNote =
      Array.isArray(out.changedFiles) && out.changedFiles.length > 0
        ? `\n\n**Changed Files (${out.changedFiles.length})**: ${out.changedFiles.map((f) => `\`${f}\``).join(', ')}`
        : '';
    const healthNote =
      out.sessionHealth?.level && out.sessionHealth.level !== 'ok'
        ? `\n\n> **Session Health (${out.sessionHealth.level})**: ${out.sessionHealth.reasons.join('；')}`
        : '';
    const resumeCmd = out.run?.executor === 'claude' ? `claude --resume ${out.threadId}` : `codex resume ${out.threadId}`;
    const resumeNote = out.threadId ? `\n\n---\nRun ID: \`${out.runId}\` | Resume: \`${resumeCmd}\`` : `\n\n---\nRun ID: \`${out.runId}\``;
    return textResult(`${out.output || out.error || '(no output)'}${filesNote}${healthNote}${resumeNote}`, out, !out.ok);
  }

  if (name === 'ac_steer') {
    const out = await controller.steerOrContinue(args.runId, args.text);
    return textResult(
      out.ok
        ? out.mode === 'steered'
          ? `Injected mid-turn steer into active Codex run \`${args.runId}\`.`
          : `Continued run \`${args.runId}\` in new turn \`${out.runId}\`.`
        : out.error || 'Failed to steer run.',
      out,
      !out.ok,
    );
  }

  if (name === 'ac_reply') {
    const out = controller.answerInteraction(args.runId, args.interactionId, {
      decision: args.decision,
      text: args.text,
      answers: args.answers,
    });
    return textResult(
      out.ok ? `Delivered reply to interaction \`${args.interactionId}\` (${out.summary || 'ok'}).` : out.error || 'Failed to answer interaction.',
      out,
      !out.ok,
    );
  }

  if (name === 'ac_setup') {
    const action = args.action || 'status';
    let config = loadWorkspaceConfig(cwd, DATA_DIR);
    if (action === 'enable-review-gate') {
      config = saveWorkspaceConfig(cwd, { reviewGateEnabled: true }, DATA_DIR);
    } else if (action === 'disable-review-gate') {
      config = saveWorkspaceConfig(cwd, { reviewGateEnabled: false }, DATA_DIR);
    } else if (action === 'configure') {
      const patch = {};
      if (typeof args.oauthProtected === 'boolean') patch.oauthProtected = args.oauthProtected;
      if (typeof args.maxAutoRounds === 'number') patch.maxAutoRounds = args.maxAutoRounds;
      if (typeof args.allowDestructiveInWorktree === 'boolean') {
        patch.allowDestructiveInWorktree = args.allowDestructiveInWorktree;
      }
      config = saveWorkspaceConfig(cwd, patch, DATA_DIR);
    }
    const env = detectEnvironment();
    const probed = await probeRunningDaemon(DATA_DIR);
    const daemon = probed && !probed.legacy ? probed : null;
    const discoveredSkills = discoverSkills(cwd);
    const skillNamespaces = Array.from(new Set(discoveredSkills.map((s) => s.namespace)));
    const report = {
      ok: true,
      cwd,
      env,
      config,
      daemonRunning: Boolean(daemon),
      daemonPort: daemon?.port || null,
      skills: discoveredSkills.map((s) => ({
        name: s.name,
        qualifiedName: s.qualifiedName,
        scope: s.scope,
        bytes: s.bytes,
      })),
    };
    const summary = [
      `## AC Environment & Configuration`,
      `- **Claude Code**: ${env.claude.installed ? `${env.claude.version} (${env.claude.path})` : 'NOT FOUND'}`,
      `- **Codex CLI**: ${env.codex.installed ? `${env.codex.version} (${env.codex.path})` : 'NOT FOUND'}`,
      `- **Python 3 PTY**: ${env.python3.installed ? env.python3.version : 'NOT FOUND'} | **Node**: ${env.nodeVersion}`,
      `- **OAuth Subscription Protection**: ${config.oauthProtected ? 'ENABLED (strips stray API keys)' : 'DISABLED (inherits shell API keys)'}`,
      `- **Stop Review Gate**: ${config.reviewGateEnabled ? 'ENABLED' : 'DISABLED (default)'}`,
      `- **Max Auto-Repair Rounds**: ${config.maxAutoRounds}`,
      `- **Shareable Skills Discovered**: ${discoveredSkills.length}${skillNamespaces.length > 0 ? ` (${skillNamespaces.slice(0, 6).join(', ')}${skillNamespaces.length > 6 ? ', ...' : ''})` : ''}`,
      `- **Persistent Daemon**: ${daemon ? `Running on 127.0.0.1:${daemon.port} (PID ${daemon.pid})` : 'Will auto-start on demand'}`,
    ].join('\n');
    return textResult(summary, report);
  }

  if (name === 'ac_orchestrate') {
    const strategy = args.strategy === 'auto' ? '' : args.strategy || '';
    const requestedSkills = Array.isArray(args.skills) ? args.skills : [];
    if (requestedSkills.length > 0) {
      try {
        resolveSkills(cwd, requestedSkills);
      } catch (err) {
        return textResult(err?.message || String(err), { ok: false, error: err?.message || String(err) }, true);
      }
    }
    const out = await controller.dispatchOrchestration({
      cwd,
      goal: args.goal,
      spec: args.spec || '',
      strategy,
      maxRounds: args.maxRounds,
      focus: args.focus || '',
      model: args.model || '',
      effort: args.effort || '',
      useWorktree: Boolean(args.useWorktree),
      skills: requestedSkills,
      background: Boolean(args.background),
    });
    if (out.background || out.handoff) {
      return textResult(
        `Started AC 3-way orchestration \`${out.runId}\` (strategy: \`${out.strategy}\`${requestedSkills.length > 0 ? `, skills: ${requestedSkills.join(', ')}` : ''}). Watch live in **AC Monitor** or check \`ac_job_status(jobId="${out.runId}")\`.`,
        out,
        false,
      );
    }
    const skillsLine =
      Array.isArray(out.pinnedSkills) && out.pinnedSkills.length > 0
        ? `- **Pinned Skills**: ${out.pinnedSkills.map((s) => `\`${s.qualifiedName}@${s.hash}\` (${(s.bytes / 1024).toFixed(1)} KiB)`).join(', ')}`
        : '';
    const text = [
      `## AC Orchestration — ${String(out.status || 'done').toUpperCase()}`,
      `- **Run ID**: \`${out.runId}\` | **Task ID**: \`${out.taskId || ''}\``,
      `- **Strategy**: \`${out.strategy}\` (${out.routeReason || ''})`,
      skillsLine,
      out.roundsCompleted !== undefined ? `- **Rounds**: ${out.roundsCompleted}/${out.maxRounds}` : '',
      out.haltedReason ? `- **Notice**: ${out.haltedReason}` : '',
      out.judgeSummary ? `\n${out.judgeSummary}` : '',
      out.finalReview?.review ? `\n${renderReviewMarkdown(out.finalReview.review, { reviewer: out.finalReview.reviewer, targetLabel: out.finalReview.targetLabel, sessionId: out.finalReview.sessionId })}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    return textResult(text, out);
  }

  if (name === 'ac_review') {
    if (args.background) {
      const job = createJobRecord(cwd, { kind: 'review', agent: 'codex', summary: `Review (${args.scope || 'uncommitted'})`, params: args }, DATA_DIR);
      const running = spawnBackgroundWorker({ cliScriptPath: CLI_PATH, cwd, jobId: job.jobId, dataDir: DATA_DIR });
      return textResult(`Started background review job \`${running.jobId}\`.`, { ok: true, background: true, job: running });
    }
    const out = await controller.runTrackedReview({
      cwd,
      adversarial: false,
      reviewer: 'codex',
      scope: args.scope || 'uncommitted',
      base: args.base || '',
      commit: args.commit || '',
      model: args.model || '',
      effort: args.effort || '',
    });
    return textResult(out.output || out.stderr || out.error || '(no review output)', out, !out.ok);
  }

  if (name === 'ac_adversarial_review') {
    if (args.background) {
      const job = createJobRecord(
        cwd,
        {
          kind: 'adversarial-review',
          agent: args.reviewer || 'codex',
          summary: `Adversarial review (${args.focus || args.scope || 'uncommitted'})`,
          params: args,
        },
        DATA_DIR,
      );
      const running = spawnBackgroundWorker({ cliScriptPath: CLI_PATH, cwd, jobId: job.jobId, dataDir: DATA_DIR });
      return textResult(`Started background adversarial review job \`${running.jobId}\`.`, { ok: true, background: true, job: running });
    }
    const out = await controller.runTrackedReview({
      cwd,
      adversarial: true,
      reviewer: args.reviewer || 'codex',
      scope: args.scope || 'uncommitted',
      base: args.base || '',
      commit: args.commit || '',
      focus: args.focus || '',
      specContext: args.specContext || '',
      model: args.model || '',
      effort: args.effort || '',
    });
    return textResult(out.markdown || out.error || '(no review output)', out, !out.ok);
  }

  if (name === 'ac_rescue') {
    const agent = args.agent || 'codex';
    const out = await controller.dispatch({
      cwd,
      prompt: String(args.task || ''),
      title: String(args.task || '').slice(0, 72),
      executor: agent,
      kind: 'rescue',
      sandbox: args.sandbox || 'workspace-write',
      worktree: Boolean(args.worktree),
      skills: Array.isArray(args.skills) ? args.skills : [],
      resume: Boolean(args.resume),
      sessionId: args.sessionId || '',
      fresh: Boolean(args.fresh),
      model: args.model || '',
      effort: args.effort || '',
      background: Boolean(args.background),
    });
    if (out.background || out.handoff) {
      return textResult(
        `Started tracked ${agent} rescue run \`${out.runId}\` (status: **${out.status}**). Watch live in **AC Monitor** or check \`ac_job_status(jobId="${out.runId}")\`.`,
        out,
        false,
      );
    }
    const resumeHint = out.threadId
      ? `\n\n---\nRun ID: \`${out.runId}\` | Resume directly: \`${agent === 'codex' ? `codex resume ${out.threadId}` : `claude --resume ${out.threadId}`}\``
      : `\n\n---\nRun ID: \`${out.runId}\``;
    return textResult(`${out.output || out.error || '(no output)'}${resumeHint}`, out, !out.ok);
  }

  // --- Live Pane Controls ---
  if (name === 'ac_pane_spawn') {
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'POST',
      pathname: '/api/panes/spawn',
      body: { ...args, cwd },
    });
    return textResult(
      `Spawned live pane \`${res.data?.pane?.paneId}\` (${res.data?.pane?.agent}, ${res.data?.pane?.sandbox}).${res.data?.pane?.writeConflictWarning ? `\nWarning: ${res.data.pane.writeConflictWarning}` : ''}`,
      res.data,
      res.status >= 400,
    );
  }

  if (name === 'ac_pane_send') {
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'POST',
      pathname: `/api/panes/${encodeURIComponent(args.paneId)}/inject`,
      body: {
        prompt: args.prompt,
        stageOnly: Boolean(args.stageOnly),
        force: Boolean(args.force),
        skills: Array.isArray(args.skills) ? args.skills : [],
      },
    });
    if (res.status >= 400) {
      return textResult(res.data?.error || `Failed to inject prompt into \`${args.paneId}\`.`, res.data, true);
    }
    const pinned = Array.isArray(res.data?.pinnedSkills) ? res.data.pinnedSkills : [];
    const skillInfo =
      pinned.length > 0
        ? ` [pinned skills: ${pinned.map((s) => `${s.qualifiedName}@${s.hash} (${(s.bytes / 1024).toFixed(1)} KiB)`).join(', ')}]`
        : '';
    return textResult(
      res.data?.queued
        ? `Queued prompt for \`${args.paneId}\` (${res.data.reason})${skillInfo}.`
        : `Injected prompt into live pane \`${args.paneId}\`${res.data?.handoffFile ? ` via ${res.data.handoffFile}` : ''}${skillInfo}.`,
      res.data,
      false,
    );
  }

  if (name === 'ac_pane_read') {
    const maxLines = Number(args.maxLines) || 80;
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'GET',
      pathname: `/api/panes/${encodeURIComponent(args.paneId)}/screen?maxLines=${maxLines}`,
    });
    const outText = [
      `Pane \`${args.paneId}\` (${res.data?.agent || ''}) — status: **${res.data?.status || 'unknown'}**`,
      res.data?.lastAssistantMessage ? `\n### Latest Assistant Message (JSONL)\n${res.data.lastAssistantMessage}` : '',
      `\n### Clean VT Screen\n\`\`\`\n${res.data?.screenText || ''}\n\`\`\``,
    ]
      .filter(Boolean)
      .join('\n');
    return textResult(outText, res.data, res.status >= 400);
  }

  if (name === 'ac_pane_close') {
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'POST',
      pathname: `/api/panes/${encodeURIComponent(args.paneId)}/close`,
      body: { keepHidden: Boolean(args.keepHidden) },
    });
    return textResult(args.keepHidden ? `Hidden pane \`${args.paneId}\` (PTY kept alive).` : `Closed pane \`${args.paneId}\`.`, res.data, res.status >= 400);
  }

  if (name === 'ac_wait_event') {
    // Cap below MCP client 180s transport deadline so callers always get a clean structured timeout response
    const timeoutMs = Math.min(150_000, Math.max(1000, Number(args.timeoutMs) || 120_000));
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'POST',
      pathname: '/api/wait',
      body: {
        paneIds: args.paneIds || [],
        timeoutMs,
        stallThresholdMs: Number(args.stallThresholdMs) || 25_000,
      },
      timeoutMs: timeoutMs + 10_000,
    });
    return textResult(
      `Wait woke on **${res.data?.reason}**${res.data?.paneId ? ` (pane \`${res.data.paneId}\`)` : ''}.`,
      res.data,
      res.status >= 400,
    );
  }

  // --- Worktrees ---
  if (name === 'ac_worktree_manage') {
    try {
      const gitReady = isGitRepo(cwd);
      if (args.action === 'list') {
        const worktrees = gitReady ? listWorktrees(cwd) : [];
        return textResult(`Found ${worktrees.length} worktree(s).`, { ok: true, cwd, isGit: gitReady, worktrees });
      }
      if (!gitReady) {
        const msg = `当前工作区不是 Git 仓库（${cwd}）。请先在 Worktree 菜单或设置中切换到你的 Git 项目目录。`;
        return textResult(msg, { ok: false, notGitRepo: true, cwd, isGit: false, error: msg }, true);
      }
      if (args.action === 'create') {
        const created = createIsolatedWorktree(cwd, {
          agent: args.agent || 'worker',
          slug: args.slug || '',
          carryDirty: args.carryDirty !== false,
        });
        return textResult(
          `Created isolated worktree \`${created.worktreePath}\` on branch \`${created.branch}\` (carried ${created.carriedFiles.length} dirty file(s)).\nNote: ${created.warning}`,
          { ok: true, cwd, isGit: true, ...created, worktrees: listWorktrees(cwd) },
        );
      }
      if (args.action === 'apply') {
        const applied = applyWorktreeToMain(cwd, args.worktreePath, {
          overwriteUntracked: Boolean(args.overwriteUntracked),
        });
        return textResult(
          `Applied changes from \`${applied.worktreePath}\` onto main workspace.`,
          { ok: true, cwd, isGit: true, ...applied, worktrees: listWorktrees(cwd) },
        );
      }
      if (args.action === 'prune') {
        const pruned = pruneWorktree(cwd, args.worktreePath, {
          deleteBranch: args.deleteBranch !== false,
          force: Boolean(args.force),
        });
        return textResult(
          `Removed worktree \`${pruned.removed}\`.`,
          { ok: true, cwd, isGit: true, ...pruned, worktrees: listWorktrees(cwd) },
        );
      }
      return textResult(`Unsupported worktree action: ${args.action}`, { ok: false, error: 'Unsupported action' }, true);
    } catch (err) {
      const msg = err?.message || String(err);
      return textResult(msg, { ok: false, cwd, isGit: isGitRepo(cwd), error: msg }, true);
    }
  }

  // --- Background Jobs & Tracked Monitor Runs ---
  if (name === 'ac_job_status') {
    if (args.jobId && String(args.jobId).startsWith('run-')) {
      const run = controller.store.getRun(args.jobId);
      if (!run) return textResult(`Run \`${args.jobId}\` not found.`, { ok: false }, true);
      const pendingNote = run.pendingInteractions?.length
        ? `\n- **Pending Interaction**: ${run.pendingInteractions.map((i) => `${i.interactionId} (${i.title})`).join(', ')}`
        : '';
      return textResult(
        `- \`${run.runId}\` [**${run.status}** · ${run.estimatedProgress}%] (${run.executor}/${run.model || 'default'}): ${run.phaseLabel?.zh || run.phase}${pendingNote}`,
        { ok: true, run },
      );
    }
    const snap = controller.store.getSnapshot({ cwd, includeAllProjects: false });
    const monitorRuns = (snap.runs || []).slice(0, 12);
    const jobs = listJobs(cwd, { limit: 20 }, DATA_DIR);
    const tasks = listOrchestrationTasks(cwd, { limit: 8 });
    const filteredJobs = args.jobId ? jobs.filter((j) => j.jobId === args.jobId) : jobs;
    const lines = [
      ...monitorRuns.map((r) => `- \`${r.runId}\` [${r.status} · ${r.estimatedProgress}%] (${r.executor}): ${r.title}`),
      ...filteredJobs.map((j) => `- \`${j.jobId}\` [${j.status}] (${j.agent}/${j.kind}): ${j.summary}`),
    ];
    return textResult(lines.length ? lines.join('\n') : 'No matching AC runs or jobs.', { ok: true, runs: monitorRuns, jobs: filteredJobs, tasks });
  }

  if (name === 'ac_job_result') {
    if (args.jobId && String(args.jobId).startsWith('run-')) {
      const run = controller.store.getRun(args.jobId);
      if (!run) return textResult(`Run \`${args.jobId}\` not found.`, { ok: false }, true);
      return textResult(run.finalOutput || run.streamText || run.error || '(no output yet)', { ok: true, run });
    }
    const data = readJobResult(cwd, args.jobId || '', DATA_DIR);
    if (!data) {
      const latestRun = controller.store.getSnapshot({ cwd, includeAllProjects: false }).activeRun;
      if (latestRun) {
        return textResult(latestRun.finalOutput || latestRun.streamText || latestRun.error || '(no output)', { ok: true, run: latestRun });
      }
      return textResult('No matching AC job or run found.', { ok: false }, true);
    }
    const md = data.result?.markdown || data.result?.output || data.logTail || JSON.stringify(data.result || data.job, null, 2);
    return textResult(md, { ok: true, ...data });
  }

  if (name === 'ac_job_cancel') {
    if (args.jobId && String(args.jobId).startsWith('run-')) {
      const out = await controller.cancelRun(args.jobId);
      return textResult(out.ok ? `Cancelled run \`${args.jobId}\`.` : out.error, out, !out.ok);
    }
    const out = cancelJob(cwd, args.jobId || '', DATA_DIR);
    return textResult(out.ok ? `Cancelled job \`${out.job?.jobId}\`.` : out.error, out, !out.ok);
  }

  // --- App-Only Hidden Visual Monitor Tools (0 LLM tokens!) ---
  if (name === 'ac_app_quota') {
    const quota = await controller.getQuota({ cwd: args.cwd || cwd, force: Boolean(args.force) });
    return textResult('quota', quota, false);
  }

  if (name === 'ac_app_models') {
    try {
      const models = await controller.getModels({ cwd: args.cwd || cwd, force: Boolean(args.force) });
      return textResult('models', models, false);
    } catch (err) {
      return textResult(err?.message || String(err), { ok: false, error: err?.message || String(err), models: [] }, true);
    }
  }

  if (name === 'ac_app_settings') {
    const settings = args.patch && typeof args.patch === 'object'
      ? controller.store.updateSettings(args.patch)
      : controller.store.getSettings();
    return textResult('settings', { ok: true, settings }, false);
  }

  if (name === 'ac_app_action') {
    const act = String(args.action || '');
    try {
      if (act === 'steer' || act === 'continue') {
        const res = await controller.steerOrContinue(args.runId, args.text);
        return textResult('ok', res, !res.ok);
      }
      if (act === 'answer') {
        const res = controller.answerInteraction(args.runId, args.interactionId, {
          decision: args.decision,
          text: args.text,
          answers: args.answers,
        });
        return textResult('ok', res, !res.ok);
      }
      if (act === 'cancel') {
        const res = await controller.cancelRun(args.runId);
        return textResult('ok', res, !res.ok);
      }
      if (act === 'save_handoff') {
        const run = controller.store.getRun(args.runId);
        if (!run) return textResult('找不到派单记录', { ok: false, error: '找不到派单记录' }, true);
        const text = String(args.text || '');
        if (!text.trim()) return textResult('引用内容不能为空', { ok: false, error: '引用内容不能为空' }, true);
        const filePath = writeHandoffFile(run.cwd, 'monitor-quote', text);
        return textResult(filePath, { ok: true, path: filePath }, false);
      }
      if (act === 'delete_run') {
        const res = controller.store.deleteRun(args.runId);
        return textResult('ok', res, !res.ok);
      }
      if (act === 'refresh_diff') {
        const res = controller.refreshRunDiff(args.runId);
        return textResult('ok', res, !res.ok);
      }
      if (act === 'add_comment') {
        if (!controller.store.getRun(args.runId)) {
          return textResult('找不到派单记录', { ok: false, error: '找不到派单记录' }, true);
        }
        const comment = controller.store.addReviewComment(args.runId, {
          filePath: args.filePath,
          line: args.line,
          side: args.side || 'new',
          text: args.text,
        });
        return textResult('ok', { ok: true, comment }, false);
      }
      if (act === 'delete_comment') {
        controller.store.deleteReviewComment(args.runId, args.commentId);
        return textResult('ok', { ok: true }, false);
      }
      if (act === 'rework_comments') {
        const res = await controller.reworkFromReviewComments(args.runId, { extraNote: args.extraNote || '' });
        return textResult('ok', res, !res.ok);
      }
      if (act === 'window_action') {
        const res = await controller.handleWindowAction(args.runId, args.windowAction || 'compact');
        return textResult('ok', res, !res.ok);
      }
      if (act === 'dispatch_quick') {
        const prompt = typeof args.text === 'string' ? args.text.trim() : '';
        if (!prompt) return textResult('Prompt text cannot be empty.', { ok: false, error: 'Prompt text cannot be empty.' }, true);
        const res = await controller.dispatch({
          cwd: args.cwd || cwd,
          prompt,
          executor: args.executor || '',
          strategy: args.strategy || '',
          sandbox: args.sandbox || '',
          worktree: Boolean(args.worktree),
          background: true,
        });
        return textResult('ok', res, !res.ok);
      }
      if (act === 'telemetry') {
        const tel = controller.store.readTelemetry({ days: Number(args.days || 7) });
        return textResult('ok', { ok: true, telemetry: tel }, false);
      }
      if (act === 'health') {
        const health = controller.getHealth();
        const env = detectEnvironment();
        return textResult('ok', { ok: true, health, env, cwd }, false);
      }
      return textResult(`Unsupported ac_app_action: ${act}`, { ok: false, error: `Unsupported action: ${act}` }, true);
    } catch (err) {
      return textResult(err?.message || String(err), { ok: false, error: err?.message || String(err) }, true);
    }
  }

  // --- App-Only Hidden PTY Tools ---
  if (name === 'ac_pty_bootstrap') {
    const safeCwd = !isInternalPluginPath(cwd, PLUGIN_ROOT) ? cwd : '';
    const pathname = safeCwd
      ? `/api/bootstrap?cwd=${encodeURIComponent(safeCwd)}`
      : '/api/bootstrap';
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'GET',
      pathname,
    });
    // Defense-in-depth at MCP boundary: reject any legacy daemon response carrying master daemonToken!
    if (res.data?.wsUrl && String(res.data.wsUrl).includes('daemonToken=')) {
      return textResult(
        'Rejected legacy daemon bootstrap response exposing master daemonToken. Restart AC daemon to upgrade to protocol v2.',
        { ok: false, legacyDaemonRejected: true },
        true,
      );
    }
    return textResult('bootstrapped', res.data, res.status >= 400);
  }

  if (name === 'ac_pty_poll') {
    const maxWaitMs = Math.min(5000, Math.max(0, Number(args.maxWaitMs ?? 2500)));
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'POST',
      pathname: '/api/stream/poll',
      body: {
        sinceSeq: Number(args.sinceSeq) || 0,
        eventSeq: args.eventSeq !== undefined ? Number(args.eventSeq) : null,
        paneCursors: args.paneCursors && typeof args.paneCursors === 'object' ? args.paneCursors : null,
        paneIds: args.paneIds || null,
        maxWaitMs,
      },
      timeoutMs: maxWaitMs + 5000,
    });
    return textResult('polled', res.data, res.status >= 400);
  }

  if (name === 'ac_pty_write') {
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'POST',
      pathname: `/api/panes/${encodeURIComponent(args.paneId)}/input`,
      body: { dataB64: args.dataB64, isHuman: args.isHuman !== false },
    });
    return textResult('written', res.data, res.status >= 400);
  }

  if (name === 'ac_pty_resize') {
    const res = await callDaemon({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      method: 'POST',
      pathname: `/api/panes/${encodeURIComponent(args.paneId)}/resize`,
      body: { cols: args.cols, rows: args.rows },
    });
    return textResult('resized', res.data, res.status >= 400);
  }

  if (name === 'ac_pty_control') {
    if (args.action === 'takeover') {
      const res = await callDaemon({
        pluginRoot: PLUGIN_ROOT,
        dataDir: DATA_DIR,
        method: 'POST',
        pathname: `/api/panes/${encodeURIComponent(args.paneId)}/takeover`,
        body: { enabled: Boolean(args.enabled) },
      });
      return textResult('ok', res.data, res.status >= 400);
    }
    if (args.action === 'update_config') {
      const res = await callDaemon({
        pluginRoot: PLUGIN_ROOT,
        dataDir: DATA_DIR,
        method: 'POST',
        pathname: '/api/setup',
        body: args,
      });
      return textResult('ok', res.data, res.status >= 400);
    }
    if (args.action === 'upload_image') {
      const res = await callDaemon({
        pluginRoot: PLUGIN_ROOT,
        dataDir: DATA_DIR,
        method: 'POST',
        pathname: '/api/upload-image',
        body: { cwd, ext: args.ext, dataB64: args.dataB64 },
      });
      return textResult('ok', res.data, res.status >= 400);
    }
    if (args.action === 'save_handoff') {
      const res = await callDaemon({
        pluginRoot: PLUGIN_ROOT,
        dataDir: DATA_DIR,
        method: 'POST',
        pathname: '/api/handoff',
        body: { cwd, prefix: args.prefix || 'quote', content: args.content || '' },
      });
      return textResult('ok', res.data, res.status >= 400);
    }
    if (args.action === 'set_workspace') {
      const raw = String(args.cwd || '').trim();
      const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
      const target = expanded ? path.resolve(expanded) : '';
      if (!target || !fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        const msg = `目录不存在：${target || '(空)'}`;
        return textResult(msg, { ok: false, error: msg }, true);
      }
      if (isInternalPluginPath(target, PLUGIN_ROOT)) {
        const msg = '不能将插件安装目录设为项目工作区';
        return textResult(msg, { ok: false, error: msg }, true);
      }
      saveLastWorkspaceCwd(target, DATA_DIR, { pluginRoot: PLUGIN_ROOT });
      cachedClientRoot = target;
      const res = await callDaemon({
        pluginRoot: PLUGIN_ROOT,
        dataDir: DATA_DIR,
        method: 'POST',
        pathname: '/api/workspace',
        body: { cwd: target },
      });
      return textResult(res.data?.ok ? `Workspace set to ${target}` : (res.data?.error || 'Failed'), res.data, res.status >= 400);
    }
  }

  return textResult(`Unknown tool: ${name}`, { ok: false }, true);
}

// --- JSON-RPC 2.0 Stdio Loop ---
function sendResponse(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function sendError(id, code, message, data = undefined) {
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } })}\n`,
  );
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Handle responses to server-initiated requests (e.g. roots/list)
  if (!method && id !== undefined && id !== null && pendingClientRequests.has(id)) {
    const resolve = pendingClientRequests.get(id);
    pendingClientRequests.delete(id);
    resolve(msg);
    return;
  }

  // Notifications have no id
  if (id === undefined || id === null) {
    if (method === 'notifications/initialized' || method === 'notifications/roots/list_changed') {
      refreshClientRoots().catch(() => {});
    }
    return;
  }

  try {
    if (method === 'initialize') {
      clientSupportsRoots = Boolean(params?.capabilities?.roots);
      sendResponse(id, {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: {
          name: 'ac-hub',
          version: '0.3.0',
        },
      });
      return;
    }

    if (method === 'ping') {
      sendResponse(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResponse(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const result = await executeTool(toolName, toolArgs);
      sendResponse(id, result);
      return;
    }

    if (method === 'resources/list') {
      const meta = await getResourceMetadata();
      const monitorMeta = {
        ui: {
          prefersBorder: false,
          csp: {
            connectDomains: [],
            resourceDomains: [],
            frameDomains: [],
            baseUriDomains: [],
          },
        },
      };
      sendResponse(id, {
        resources: [
          {
            uri: MONITOR_URI,
            name: 'AC Monitor',
            description: 'Visual dispatch & live progress monitor for Codex (app-server), Claude Code, and 3-way Orchestration.',
            mimeType: 'text/html;profile=mcp-app',
            _meta: monitorMeta,
          },
          {
            uri: APP_URI,
            name: 'AC Terminal',
            description: 'Dual-entrypoint BSP terminal workbench for live Codex TUI and Claude Code TUI.',
            mimeType: 'text/html;profile=mcp-app',
            _meta: meta,
          },
        ],
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri === MONITOR_URI) {
        const htmlPath = process.env.AC_MONITOR_HTML || path.join(PLUGIN_ROOT, 'runtime', 'ui', 'monitor-app.html');
        const html = fs.readFileSync(htmlPath, 'utf8');
        sendResponse(id, {
          contents: [
            {
              uri: MONITOR_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                  csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
                },
              },
            },
          ],
        });
        return;
      }
      if (uri !== APP_URI) {
        sendError(id, -32602, `Unknown resource URI: ${uri}`);
        return;
      }
      const htmlPath = process.env.AC_APP_HTML || path.join(PLUGIN_ROOT, 'runtime', 'ui', 'global-app.html');
      const html = fs.readFileSync(htmlPath, 'utf8');
      const meta = await getResourceMetadata({ allowSpawn: true });
      sendResponse(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: meta,
          },
        ],
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err?.message || String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleRpc(msg);
});
