/**
 * Unified Dispatch Controller connecting:
 *  - Official `CodexAppServerClient` (`codex app-server --stdio`)
 *  - `MonitorStore` (live progress timelines, diffs, review comments, 7-day telemetry)
 *  - Claude headless runner & 3-way `runAutoOrchestration`
 *  - Automatic concurrent Git Worktree isolation with APFS CoW / Reflink warmup
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServerClient, normalizeSandboxMode } from './codex-app-server.mjs';
import { buildEnrichedPath, findBinary } from './env-auth.mjs';
import {
  applyWorktreeToMain,
  captureWorkspaceDiff,
  createIsolatedWorktree,
  getRepoRoot,
  isGitRepo,
  pruneWorktree,
} from './git.mjs';
import { MonitorStore, parseUnifiedDiffFiles } from './monitor-store.mjs';
import { chooseDynamicStrategy, runAutoOrchestration } from './orchestrator.mjs';
import { renderReviewMarkdown } from './prompts.mjs';
import { runAdversarialReview, runClaudeHeadless, runCodexReview } from './runners.mjs';
import { attachPinnedSkillsToPrompt, resolveSkills } from './skills.mjs';
import { loadWorkspaceConfig, saveWorkspaceConfig } from './state.mjs';

const DEFAULT_SYNC_WAIT_SEC = 120;
const MAX_SYNC_WAIT_SEC = 150;

function extractSafeHost(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl.trim());
    return String(u.hostname || '').toLowerCase();
  } catch {
    return '';
  }
}

function readClaudeLocalSettings(claudeSettingsPath) {
  const settingsPath = claudeSettingsPath || path.join(os.homedir(), '.claude', 'settings.json');
  try {
    if (!fs.existsSync(settingsPath)) return { providerHost: '', model: '' };
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const env = parsed?.env && typeof parsed.env === 'object' ? parsed.env : {};
    const baseUrl = env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL || '';
    const host = extractSafeHost(baseUrl);
    const providerHost = host && host !== 'api.anthropic.com' ? host : '';
    const model = String(parsed?.model || env.ANTHROPIC_MODEL || '').trim();
    return { providerHost, model };
  } catch {
    return { providerHost: '', model: '' };
  }
}

function probeClaudeAuthStatus({ claudeBin, timeoutMs = 1800 } = {}) {
  return new Promise((resolve) => {
    if (!claudeBin) return resolve(null);
    execFile(
      claudeBin,
      ['auth', 'status', '--json'],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        env: { ...process.env, PATH: buildEnrichedPath() },
      },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const obj = JSON.parse(String(stdout).trim());
          resolve({
            loggedIn: Boolean(obj.loggedIn),
            authMethod: String(obj.authMethod || ''),
            apiProvider: String(obj.apiProvider || ''),
            subscriptionType: String(obj.subscriptionType || obj.plan || ''),
          });
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function resolveEffortForTask(preferredEffort, explicitEffort, prompt) {
  if (explicitEffort && explicitEffort !== 'inherit' && explicitEffort !== 'auto') {
    return String(explicitEffort);
  }
  const pref = String(preferredEffort || 'inherit');
  if (pref === 'inherit' && explicitEffort !== 'auto') {
    // Strictly inherit ~/.codex/config.toml `model_reasoning_effort` without overriding!
    return '';
  }
  if (pref && pref !== 'inherit' && pref !== 'auto') {
    return pref;
  }
  const text = String(prompt || '').toLowerCase();
  if (/\b(race condition|deadlock|concurrency|security|crypto|architecture|algorithm|并发|死锁|鉴权|算法|架构)\b/i.test(text)) {
    return 'high';
  }
  if (/\b(typo|rename|format|lint|comment|docstring|改名|格式化|注释)\b/i.test(text) && text.length < 220) {
    return 'low';
  }
  return 'medium';
}

export class DispatchController {
  constructor({ dataDir, promptsDir, schemasDir, codexClient = null, store = null } = {}) {
    this.dataDir = dataDir;
    this.promptsDir = promptsDir;
    this.schemasDir = schemasDir;
    this.store = store || new MonitorStore(dataDir);
    this.codex = codexClient || new CodexAppServerClient({ oauthProtected: true });
    this.activeHandles = new Map(); // runId -> { kind, steer?, cancel?, threadId?, cwd, repoRoot, sandbox }
    this._claudeQuotaCache = { data: null, fetchedAt: 0 };
  }

  _hasActiveWriteInRepo(repoRoot) {
    if (!repoRoot) return false;
    const norm = path.resolve(repoRoot);
    for (const handle of this.activeHandles.values()) {
      if (handle.sandbox !== 'read-only' && handle.repoRoot && path.resolve(handle.repoRoot) === norm && !handle.worktreePath) {
        return true;
      }
    }
    return false;
  }

  getHealth() {
    return {
      ok: true,
      codexAppServer: this.codex.getHealth(),
      activeRuns: this.activeHandles.size,
      settings: this.store.getSettings(),
    };
  }

  async readClaudeQuotaSummary({ cwd = '', force = false, claudeSettingsPath = '' } = {}) {
    const now = Date.now();
    const usage = this.store.getExecutorUsageSummary('claude', { days: 7 });
    const settings = this.store.getSettings();
    let base = this._claudeQuotaCache.data;

    if (force || !base || now - this._claudeQuotaCache.fetchedAt >= 60_000) {
      const local = readClaudeLocalSettings(claudeSettingsPath);
      const envHost = extractSafeHost(process.env.ANTHROPIC_BASE_URL || '');
      const providerHost = local.providerHost || (envHost && envHost !== 'api.anthropic.com' ? envHost : '');
      const claudeBin = findBinary('claude', 'AC_CLAUDE_BIN');
      const auth = providerHost ? null : await probeClaudeAuthStatus({ claudeBin });
      let mode = 'cli';
      if (providerHost) mode = 'custom-proxy';
      else if (auth?.loggedIn && /claude\.ai|oauth/i.test(auth.authMethod)) mode = 'oauth';
      else if (auth?.loggedIn || process.env.ANTHROPIC_API_KEY) mode = 'api-key';

      base = {
        installed: Boolean(claudeBin),
        mode,
        providerHost,
        loggedIn: Boolean(auth?.loggedIn),
        authMethod: auth?.authMethod || '',
        subscriptionType: auth?.subscriptionType || '',
        configModel: local.model || '',
        fetchedAt: new Date().toISOString(),
      };
      this._claudeQuotaCache = { data: base, fetchedAt: now };
    }

    const model = settings.claudeModel || base.configModel || usage.latestModel || '';
    return {
      available: false,
      ...base,
      model,
      today: usage.today,
      week: usage.week,
    };
  }

  async getQuota({ cwd = '', force = false } = {}) {
    if (cwd) {
      const wsCfg = loadWorkspaceConfig(cwd, this.dataDir);
      this.codex.setOauthProtected(wsCfg.oauthProtected);
    }
    const [codexQuota, claudeSummary] = await Promise.all([
      this.codex.readRateLimits({ force }),
      this.readClaudeQuotaSummary({ cwd, force }),
    ]);
    return {
      ...codexQuota,
      codex: codexQuota,
      claude: claudeSummary,
    };
  }

  async getModels({ cwd = '', force = false } = {}) {
    if (cwd) {
      const wsCfg = loadWorkspaceConfig(cwd, this.dataDir);
      this.codex.setOauthProtected(wsCfg.oauthProtected);
    }
    return this.codex.listModels({ force });
  }

  /**
   * Main unified dispatch entry for Codex (via official `codex app-server`),
   * Claude Code, or 3-way Orchestration.
   */
  async dispatch({
    cwd,
    prompt,
    title = '',
    executor = '', // '' -> settings.preferredExecutor ('codex'|'claude'|'auto')
    kind = 'dispatch',
    sandbox = '', // '' -> settings.defaultSandbox ('workspace-write')
    approvalPolicy = '', // '' -> settings.approvalPolicy ('never')
    model = '',
    effort = '',
    speed = '', // '' -> settings.codexSpeed
    worktree = false,
    skills = [],
    resume = false,
    sessionId = '',
    fresh = false,
    ephemeral = undefined,
    background = false,
    syncWaitSec = undefined,
    clientRequestId = '',
    strategy = 'auto',
    focus = '',
    maxRounds = undefined,
    localImages = [],
    outputSchema = null,
    roundNumber = 1,
  }) {
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const wsCfg = loadWorkspaceConfig(resolvedCwd, this.dataDir);
    const settings = this.store.getSettings();

    let targetExecutor = String(executor || settings.preferredExecutor || 'codex').toLowerCase();
    if (targetExecutor === 'auto' || targetExecutor === '3way') targetExecutor = 'orchestrate';
    if (!['codex', 'claude', 'orchestrate'].includes(targetExecutor)) targetExecutor = 'codex';
    if (targetExecutor === 'orchestrate' && sandbox === 'read-only') {
      return { ok: false, error: '三方编排的实现阶段需要工作区写权限，请选择可写沙箱。' };
    }

    // 1. Idempotency & duplicate-prompt check
    const dup = this.store.findDuplicateRun({
      clientRequestId,
      cwd: resolvedCwd,
      executor: targetExecutor,
      prompt,
    });
    if (dup) {
      return {
        ok: true,
        deduplicated: true,
        dedupReason: dup.reason,
        run: dup.run,
        runId: dup.run.runId,
        status: dup.run.status,
      };
    }

    // 2. Orchestration path (3-way AGY + Claude + Codex)
    if (targetExecutor === 'orchestrate') {
      return this.dispatchOrchestration({
        cwd: resolvedCwd,
        goal: prompt,
        title,
        strategy: strategy === 'auto' ? '' : strategy,
        focus,
        maxRounds,
        model,
        effort,
        useWorktree: Boolean(worktree),
        skills,
        background,
        syncWaitSec,
        clientRequestId,
      });
    }

    // 3. Sandbox & Worktree auto-isolation on concurrent Git write
    const effectiveSandbox = normalizeSandboxMode(sandbox || settings.defaultSandbox || 'workspace-write');
    const isGit = isGitRepo(resolvedCwd);
    const repoRoot = isGit ? getRepoRoot(resolvedCwd) : '';
    const needAutoWorktree =
      isGit &&
      effectiveSandbox !== 'read-only' &&
      !sessionId &&
      (Boolean(worktree) || this._hasActiveWriteInRepo(repoRoot));

    let effectiveCwd = resolvedCwd;
    let worktreeInfo = null;
    if (needAutoWorktree) {
      worktreeInfo = createIsolatedWorktree(resolvedCwd, {
        agent: targetExecutor,
        carryDirty: true,
        warmup: true,
      });
      effectiveCwd = worktreeInfo.worktreePath;
    }

    // 4. Optional pinned skills attachment
    const requestedSkills = Array.isArray(skills) ? skills : [];
    let effectivePrompt = String(prompt || '');
    let pinnedSkills = [];
    if (requestedSkills.length > 0) {
      const attached = attachPinnedSkillsToPrompt(effectiveCwd, effectivePrompt, requestedSkills, {
        inlineSkillBody: Boolean(worktreeInfo),
      });
      effectivePrompt = attached.prompt;
      pinnedSkills = attached.pinnedSkills;
    }

    const effectiveEffort = resolveEffortForTask(settings.codexEffort, effort, effectivePrompt);
    const effectiveSpeed = speed || settings.codexSpeed || 'inherit';
    const effectiveModel =
      model || (targetExecutor === 'codex' ? settings.codexModel : settings.claudeModel) || '';
    const effectiveApproval = approvalPolicy || settings.approvalPolicy || 'never';
    const effectiveEphemeral = typeof ephemeral === 'boolean' ? ephemeral : Boolean(settings.ephemeralThreads);

    let resumeId = '';
    if (!fresh) {
      if (sessionId) resumeId = String(sessionId);
      else if (resume) {
        resumeId = targetExecutor === 'codex' ? wsCfg.lastCodexSessionId || '' : wsCfg.lastClaudeSessionId || '';
      }
    }

    const run = this.store.createRun({
      cwd: resolvedCwd,
      executor: targetExecutor,
      kind,
      title: title || prompt,
      prompt,
      model: effectiveModel,
      effort: targetExecutor === 'codex' ? effectiveEffort : (effort || ''),
      speed: targetExecutor === 'codex' ? effectiveSpeed : 'inherit',
      sandbox: effectiveSandbox,
      worktreePath: worktreeInfo?.worktreePath || '',
      branch: worktreeInfo?.branch || '',
      threadId: resumeId,
      roundNumber,
      clientRequestId,
      pinnedSkills,
    });

    if (worktreeInfo) {
      const warmNote = worktreeInfo.warmedDeps?.length
        ? `（CoW 秒级预热：${worktreeInfo.warmedDeps.map((w) => w.path).join(', ')}）`
        : '';
      this.store.updateRun(
        run.runId,
        (r) => {
          r.steps.push({
            id: `wt-${Date.now()}`,
            type: 'note',
            title: `已创建隔离工作副本分支 ${worktreeInfo.branch}${warmNote}`,
            status: 'completed',
            startedAt: new Date().toISOString(),
          });
        },
        { persist: true },
      );
    }

    // 5. Launch Executor
    if (targetExecutor === 'codex') {
      return this._runCodexAppServerTurn(run, {
        effectiveCwd,
        repoRoot,
        worktreePath: worktreeInfo?.worktreePath || '',
        prompt: effectivePrompt,
        sandbox: effectiveSandbox,
        approvalPolicy: effectiveApproval,
        model: effectiveModel,
        effort: effectiveEffort,
        speed: effectiveSpeed,
        ephemeral: effectiveEphemeral,
        resumeThreadId: resumeId,
        oauthProtected: wsCfg.oauthProtected,
        localImages,
        outputSchema,
        background,
        syncWaitSec,
      });
    }

    return this._runClaudeTurn(run, {
      effectiveCwd,
      repoRoot,
      worktreePath: worktreeInfo?.worktreePath || '',
      prompt: effectivePrompt,
      sandbox: effectiveSandbox,
      model: effectiveModel,
      resumeSessionId: resumeId,
      oauthProtected: wsCfg.oauthProtected,
      background,
      syncWaitSec,
    });
  }

  async _runCodexAppServerTurn(
    run,
    {
      effectiveCwd,
      repoRoot,
      worktreePath,
      prompt,
      sandbox,
      approvalPolicy,
      model,
      effort,
      speed,
      ephemeral,
      resumeThreadId,
      oauthProtected,
      localImages,
      outputSchema,
      background,
      syncWaitSec,
    },
  ) {
    this.codex.setOauthProtected(oauthProtected);

    let handle;
    try {
      handle = await this.codex.startManagedTurn({
        cwd: effectiveCwd,
        prompt,
        sandbox,
        approvalPolicy,
        model,
        effort,
        speed,
        ephemeral,
        resumeThreadId,
        localImages,
        outputSchema,
        onEvent: (method, params) => {
          this.store.ingestCodexNotification(run.runId, method, params);
        },
        onInteraction: (phase, entry) => {
          if (phase === 'requested') {
            this.store.addInteraction(run.runId, entry);
          } else {
            this.store.resolveInteraction(run.runId, entry.interactionId);
          }
        },
      });
    } catch (err) {
      const failed = this.store.completeRun(run.runId, {
        status: 'failed',
        error: err?.message || String(err),
      });
      return { ok: false, runId: run.runId, status: 'failed', error: failed.error, run: failed };
    }

    this.store.updateRun(
      run.runId,
      (r) => {
        r.threadId = handle.threadId;
        if (handle.turnId) r.turnId = handle.turnId;
        if (handle.resolvedModel) r.model = handle.resolvedModel;
        if (handle.resolvedEffort) r.effort = handle.resolvedEffort;
        if (handle.resolvedProvider) r.modelProvider = handle.resolvedProvider;
        if (handle.resolvedServiceTier === 'fast') r.speed = 'fast';
        if (r.status === 'connecting' || r.status === 'queued') r.status = 'running';
        if (r.phase === 'connecting') r.phase = 'thinking';
      },
      { persist: true },
    );

    const activeEntry = {
      kind: 'codex',
      handle,
      threadId: handle.threadId,
      cwd: effectiveCwd,
      repoRoot,
      worktreePath,
      sandbox,
      steer: (text) => handle.steer(text),
      cancel: () => handle.interrupt(),
    };
    this.activeHandles.set(run.runId, activeEntry);

    // Attach completion handler in background regardless of sync/async wait
    const completionPromise = handle.done.then((outcome) => {
      this.activeHandles.delete(run.runId);
      let diffText = outcome.diff || '';
      if (!diffText && sandbox !== 'read-only') {
        const snap = captureWorkspaceDiff(effectiveCwd);
        if (snap.diff) diffText = snap.diff;
      }
      if (outcome.threadId) {
        saveWorkspaceConfig(run.cwd, { lastCodexSessionId: outcome.threadId }, this.dataDir);
      }
      return this.store.completeRun(run.runId, {
        status: outcome.status || (outcome.ok ? 'completed' : 'failed'),
        output: outcome.output || '',
        error: outcome.error || null,
        diffText,
        sessionId: outcome.threadId || '',
      });
    });

    const waitSec = background
      ? 0
      : Math.max(0, Math.min(MAX_SYNC_WAIT_SEC, Number(syncWaitSec ?? DEFAULT_SYNC_WAIT_SEC)));

    if (waitSec === 0) {
      return {
        ok: true,
        background: true,
        runId: run.runId,
        threadId: handle.threadId,
        status: 'running',
        run: this.store.getRun(run.runId),
      };
    }

    const raced = await Promise.race([
      completionPromise.then((finishedRun) => ({ done: true, run: finishedRun })),
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ done: false, run: this.store.getRun(run.runId) }), waitSec * 1000);
        if (t?.unref) t.unref();
      }),
    ]);

    if (!raced.done) {
      return {
        ok: true,
        handoff: true,
        runId: run.runId,
        threadId: handle.threadId,
        status: raced.run?.status || 'running',
        run: raced.run,
      };
    }

    return {
      ok: raced.run.status === 'completed',
      runId: run.runId,
      threadId: raced.run.threadId,
      status: raced.run.status,
      output: raced.run.finalOutput,
      error: raced.run.error,
      changedFiles: (raced.run.diffFiles || []).map((f) => f.path),
      sessionHealth: raced.run.sessionHealth,
      run: raced.run,
    };
  }

  async _runClaudeTurn(
    run,
    { effectiveCwd, repoRoot, worktreePath, prompt, sandbox, model, resumeSessionId, oauthProtected, background, syncWaitSec },
  ) {
    let cancelled = false;
    const activeEntry = {
      kind: 'claude',
      cwd: effectiveCwd,
      repoRoot,
      worktreePath,
      sandbox,
      cancel: async () => {
        cancelled = true;
        this.store.completeRun(run.runId, { status: 'cancelled', error: 'Cancelled by user.' });
      },
    };
    this.activeHandles.set(run.runId, activeEntry);

    this.store.updateRun(
      run.runId,
      (r) => {
        r.status = 'running';
        r.phase = 'thinking';
        r.steps.push({
          id: `claude-start-${Date.now()}`,
          type: 'thought',
          text: 'Claude Code 正在分析工作区并执行任务...',
          status: 'running',
          startedAt: new Date().toISOString(),
        });
      },
      { persist: true },
    );

    const completionPromise = runClaudeHeadless({
      cwd: effectiveCwd,
      prompt,
      role: sandbox === 'read-only' ? 'reviewer' : 'writer',
      permissionMode: sandbox === 'read-only' ? 'plan' : 'acceptEdits',
      model,
      resumeSessionId,
      oauthProtected,
      onProgress: (line) => {
        if (cancelled) return;
        const clean = String(line || '').trim();
        if (!clean) return;
        this.store.updateRun(run.runId, (r) => {
          r.phase = 'editing';
          if (clean.length < 400 && !clean.startsWith('{')) {
            r.streamText = clean;
          }
        });
      },
    })
      .then((out) => {
        this.activeHandles.delete(run.runId);
        if (cancelled) return this.store.getRun(run.runId);
        let diffText = '';
        if (sandbox !== 'read-only') {
          const snap = captureWorkspaceDiff(effectiveCwd);
          if (snap.diff) diffText = snap.diff;
        }
        if (out.sessionId) {
          saveWorkspaceConfig(run.cwd, { lastClaudeSessionId: out.sessionId }, this.dataDir);
        }
        return this.store.completeRun(run.runId, {
          status: out.ok ? 'completed' : 'failed',
          output: out.output || '',
          error: out.ok ? null : out.stderr || 'Claude execution failed',
          diffText,
          sessionId: out.sessionId || '',
          model: out.model || '',
          tokenUsage: out.tokenUsage || null,
          costUsd: out.costUsd,
        });
      })
      .catch((err) => {
        this.activeHandles.delete(run.runId);
        if (cancelled) return this.store.getRun(run.runId);
        return this.store.completeRun(run.runId, { status: 'failed', error: err?.message || String(err) });
      });

    const waitSec = background
      ? 0
      : Math.max(0, Math.min(MAX_SYNC_WAIT_SEC, Number(syncWaitSec ?? DEFAULT_SYNC_WAIT_SEC)));

    if (waitSec === 0) {
      return { ok: true, background: true, runId: run.runId, status: 'running', run: this.store.getRun(run.runId) };
    }

    const raced = await Promise.race([
      completionPromise.then((finishedRun) => ({ done: true, run: finishedRun })),
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ done: false, run: this.store.getRun(run.runId) }), waitSec * 1000);
        if (t?.unref) t.unref();
      }),
    ]);

    if (!raced.done) {
      return { ok: true, handoff: true, runId: run.runId, status: 'running', run: raced.run };
    }
    return {
      ok: raced.run.status === 'completed',
      runId: run.runId,
      threadId: raced.run.threadId,
      status: raced.run.status,
      output: raced.run.finalOutput,
      error: raced.run.error,
      changedFiles: (raced.run.diffFiles || []).map((f) => f.path),
      run: raced.run,
    };
  }

  /**
   * Runs 3-way AGY + Claude + Codex orchestration while streaming every phase & round
   * directly into the visual MonitorStore!
   */
  async dispatchOrchestration({
    cwd,
    goal,
    spec = '',
    title = '',
    strategy = '',
    focus = '',
    maxRounds = undefined,
    model = '',
    effort = '',
    useWorktree = false,
    skills = [],
    background = false,
    syncWaitSec = undefined,
    clientRequestId = '',
  }) {
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const requestedSkills = Array.isArray(skills) ? skills : [];
    if (requestedSkills.length > 0) {
      resolveSkills(resolvedCwd, requestedSkills);
    }

    const routed = chooseDynamicStrategy(goal, { explicitStrategy: strategy });
    const run = this.store.createRun({
      cwd: resolvedCwd,
      executor: 'orchestrate',
      kind: 'orchestrate',
      strategy: routed.strategy,
      title: title || `[${routed.strategy}] ${goal}`,
      prompt: spec || goal,
      model: model || 'multi',
      effort: effort || 'high',
      sandbox: 'workspace-write',
      clientRequestId,
    });

    this.store.updateRun(
      run.runId,
      (r) => {
        r.status = 'running';
        r.phase = 'thinking';
        r.orchestration = {
          strategy: routed.strategy,
          routeReason: routed.reason,
          round: 1,
          maxRounds: Number(maxRounds || 4),
          rounds: [],
        };
        r.steps.push({
          id: `route-${Date.now()}`,
          type: 'thought',
          text: `动态路由：${routed.strategy} — ${routed.reason}`,
          status: 'completed',
          startedAt: new Date().toISOString(),
        });
      },
      { persist: true },
    );

    const completionPromise = runAutoOrchestration({
      cwd: resolvedCwd,
      goal,
      spec,
      strategy: routed.strategy,
      maxRounds,
      focus,
      model,
      effort,
      useWorktree,
      skills: requestedSkills,
      promptsDir: this.promptsDir,
      schemasDir: this.schemasDir,
      dataDir: this.dataDir,
      onStageChange: (ev) => {
        this.store.updateRun(
          run.runId,
          (r) => {
            if (!r.orchestration) r.orchestration = {};
            r.orchestration.round = ev.round || r.orchestration.round || 1;
            if (ev.phase === 'impl' || ev.phase === 'race_impl') {
              r.phase = 'editing';
              r.steps.push({
                id: `stage-${ev.phase}-${ev.round}-${Date.now()}`,
                type: 'command',
                command: ev.phase === 'race_impl'
                  ? '双 Worktree 并行赛马实现 (Claude vs Codex)'
                  : `第 ${ev.round} 轮实现 (${ev.writer || 'writer'})`,
                status: 'running',
                startedAt: new Date().toISOString(),
              });
            } else if (ev.phase === 'review' || ev.phase === 'race_judge') {
              r.phase = 'reviewing';
              // Mark previous running stage step done
              for (const s of r.steps) {
                if (s.status === 'running') s.status = 'completed';
              }
              r.steps.push({
                id: `stage-${ev.phase}-${ev.round}-${Date.now()}`,
                type: 'review',
                command: ev.phase === 'race_judge'
                  ? '盲评对比双候选分支 Diff'
                  : `第 ${ev.round} 轮脱敏红队对抗审查 (${ev.reviewer || 'reviewer'})`,
                status: 'running',
                startedAt: new Date().toISOString(),
              });
            }
          },
          { persist: true },
        );
      },
    })
      .then((out) => {
        const diffTarget = out.worktree?.worktreePath || resolvedCwd;
        const diffSnap = captureWorkspaceDiff(diffTarget);
        const reviewMd = out.finalReview?.review
          ? renderReviewMarkdown(out.finalReview.review, {
              reviewer: out.finalReview.reviewer,
              targetLabel: out.finalReview.targetLabel,
              sessionId: out.finalReview.sessionId,
            })
          : '';
        const summary = [
          `## AC 三方编排 — ${String(out.status || '').toUpperCase()}`,
          `- 策略: \`${out.strategy}\``,
          out.roundsCompleted !== undefined ? `- 轮次: ${out.roundsCompleted}/${out.maxRounds}` : '',
          out.haltedReason ? `- 提示: ${out.haltedReason}` : '',
          out.judgeSummary ? `\n${out.judgeSummary}` : '',
          reviewMd ? `\n${reviewMd}` : '',
        ]
          .filter(Boolean)
          .join('\n');

        this.store.updateRun(run.runId, (r) => {
          for (const s of r.steps) {
            if (s.status === 'running') s.status = 'completed';
          }
          if (out.worktree?.worktreePath) {
            r.worktreePath = out.worktree.worktreePath;
            r.branch = out.worktree.branch;
          }
        });

        const completed = this.store.completeRun(run.runId, {
          status: out.status === 'completed' ? 'completed' : 'failed',
          output: summary,
          error: out.status === 'completed' ? null : out.haltedReason || null,
          diffText: diffSnap.diff,
          orchestration: {
            strategy: out.strategy,
            routeReason: out.routeReason,
            round: out.roundsCompleted || 1,
            maxRounds: out.maxRounds || 4,
            rounds: out.state?.rounds || [],
            candidates: out.candidates || null,
          },
        });
        return { out, run: completed };
      })
      .catch((err) => {
        const failed = this.store.completeRun(run.runId, { status: 'failed', error: err?.message || String(err) });
        return { out: null, run: failed, error: err?.message || String(err) };
      });

    const waitSec = background
      ? 0
      : Math.max(0, Math.min(MAX_SYNC_WAIT_SEC, Number(syncWaitSec ?? DEFAULT_SYNC_WAIT_SEC)));

    if (waitSec === 0) {
      return { ok: true, background: true, runId: run.runId, strategy: routed.strategy, status: 'running', run: this.store.getRun(run.runId) };
    }

    const raced = await Promise.race([
      completionPromise.then((res) => ({ done: true, ...res })),
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ done: false, run: this.store.getRun(run.runId) }), waitSec * 1000);
        if (t?.unref) t.unref();
      }),
    ]);

    if (!raced.done) {
      return { ok: true, handoff: true, runId: run.runId, strategy: routed.strategy, status: 'running', run: raced.run };
    }
    return {
      ok: raced.run.status === 'completed',
      runId: run.runId,
      ...(raced.out || {}),
      run: raced.run,
    };
  }

  /**
   * Tracks standalone review / adversarial-review inside MonitorStore too!
   */
  async runTrackedReview({
    cwd,
    adversarial = false,
    reviewer = 'codex',
    scope = 'uncommitted',
    base = '',
    commit = '',
    focus = '',
    specContext = '',
    model = '',
    effort = '',
  }) {
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const wsCfg = loadWorkspaceConfig(resolvedCwd, this.dataDir);
    const run = this.store.createRun({
      cwd: resolvedCwd,
      executor: reviewer,
      kind: adversarial ? 'adversarial-review' : 'review',
      title: adversarial ? `红队对抗审查 (${focus || scope})` : `只读代码审查 (${scope})`,
      prompt: focus || `Review ${scope}`,
      model,
      effort: effort || 'high',
      sandbox: 'read-only',
    });

    this.store.updateRun(
      run.runId,
      (r) => {
        r.status = 'running';
        r.phase = 'reviewing';
        r.steps.push({
          id: `rev-${Date.now()}`,
          type: 'review',
          command: adversarial ? `Redacted 对抗审查 (${reviewer})` : `只读审查 (${scope})`,
          status: 'running',
          startedAt: new Date().toISOString(),
        });
      },
      { persist: true },
    );

    try {
      if (adversarial) {
        const out = await runAdversarialReview({
          cwd: resolvedCwd,
          reviewer,
          scope,
          base,
          commit,
          focus,
          specContext,
          model,
          effort,
          oauthProtected: wsCfg.oauthProtected,
          promptsDir: this.promptsDir,
          schemasDir: this.schemasDir,
        });
        const md = renderReviewMarkdown(out.review, {
          reviewer: out.reviewer,
          targetLabel: out.targetLabel,
          sessionId: out.sessionId,
        });
        this.store.updateRun(run.runId, (r) => {
          for (const s of r.steps) s.status = out.ok ? 'completed' : 'failed';
        });
        const finished = this.store.completeRun(run.runId, {
          status: out.ok ? 'completed' : 'failed',
          output: md,
          error: out.ok ? null : out.stderr || 'Review failed',
          sessionId: out.sessionId || '',
        });
        return { ...out, markdown: md, runId: run.runId, run: finished };
      }

      const out = await runCodexReview({
        cwd: resolvedCwd,
        scope,
        base,
        commit,
        model,
        effort,
        oauthProtected: wsCfg.oauthProtected,
      });
      if (out.sessionId) saveWorkspaceConfig(resolvedCwd, { lastCodexSessionId: out.sessionId }, this.dataDir);
      this.store.updateRun(run.runId, (r) => {
        for (const s of r.steps) s.status = out.ok ? 'completed' : 'failed';
      });
      const finished = this.store.completeRun(run.runId, {
        status: out.ok ? 'completed' : 'failed',
        output: out.output || '',
        error: out.ok ? null : out.stderr || 'Review failed',
        sessionId: out.sessionId || '',
      });
      return { ...out, runId: run.runId, run: finished };
    } catch (err) {
      const finished = this.store.completeRun(run.runId, { status: 'failed', error: err?.message || String(err) });
      return { ok: false, error: err?.message || String(err), runId: run.runId, run: finished };
    }
  }

  /**
   * Mid-turn Steer (if active Codex turn) OR Reply & Continue (if completed run).
   */
  async steerOrContinue(runId, text) {
    const cleanText = String(text || '').trim();
    if (!cleanText) return { ok: false, error: 'Prompt text cannot be empty.' };
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, error: `Run not found: ${runId}` };

    const active = this.activeHandles.get(runId);
    if (active && active.kind === 'codex' && typeof active.steer === 'function') {
      await active.steer(cleanText);
      this.store.recordSteer(runId, cleanText);
      return { ok: true, mode: 'steered', runId, threadId: run.threadId };
    }

    // Completed/idle run -> continue in the same thread & directory/worktree!
    const targetCwd = run.worktreePath || run.cwd;
    const next = await this.dispatch({
      cwd: targetCwd,
      prompt: cleanText,
      title: `续跑：${cleanText.slice(0, 64)}`,
      executor: run.executor === 'orchestrate' ? 'codex' : run.executor,
      sandbox: run.sandbox,
      model: run.model,
      effort: this.store.getSettings().codexEffort === 'inherit' ? '' : run.effort,
      speed: run.speed,
      sessionId: run.threadId || '',
      roundNumber: (run.roundNumber || 1) + 1,
      background: true,
    });
    return { ...next, mode: 'continued' };
  }

  answerInteraction(runId, interactionId, payload) {
    const res = this.codex.respondToInteraction(interactionId, payload);
    if (!res.ok) return res;
    const summary = payload?.text
      ? String(payload.text)
      : payload?.answers
        ? Object.entries(payload.answers)
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v?.answers ? v.answers.join(', ') : String(v)}`)
            .join(' | ')
        : `审批结果：${payload?.decision || 'accept'}`;
    if (runId) {
      this.store.resolveInteraction(runId, interactionId, summary);
    }
    return { ...res, summary };
  }

  async cancelRun(runId) {
    const active = this.activeHandles.get(runId);
    if (!active) {
      const existing = this.store.getRun(runId);
      if (!existing) return { ok: false, error: `Run not found: ${runId}` };
      return { ok: true, alreadyFinished: true, status: existing.status };
    }
    try {
      await active.cancel?.();
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
    this.store.updateRun(runId, (r) => {
      if (['queued', 'connecting', 'running', 'waiting_user'].includes(r.status)) {
        r.phase = 'cancelled';
      }
    });
    return { ok: true, runId, status: 'cancelling' };
  }

  /**
   * Sends all unresolved inline Diff review comments back to Codex in the same thread/worktree for surgical rework!
   */
  async reworkFromReviewComments(runId, { extraNote = '' } = {}) {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, error: `Run not found: ${runId}` };
    const comments = (run.reviewComments || []).filter((c) => !c.resolved);
    if (comments.length === 0 && !extraNote.trim()) {
      return { ok: false, error: 'No unresolved review comments to send.' };
    }

    const lines = [
      '请根据以下逐行代码评审意见进行精准返工修复，并重新运行相关测试验证：',
      '',
      ...comments.map((c, idx) => `${idx + 1}. \`${c.path}:${c.line}\` — ${c.text}`),
      ...(extraNote.trim() ? ['', `补充要求：${extraNote.trim()}`] : []),
    ];
    const prompt = lines.join('\n');
    const result = await this.steerOrContinue(runId, prompt);
    if (result.ok) this.store.markCommentsResolved(runId, new Set(comments.map((c) => c.id)));
    return result;
  }

  /**
   * Refreshes unified workspace diff for a run on demand (e.g. from UI Diff tab).
   */
  refreshRunDiff(runId) {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, error: 'Run not found' };
    const target = run.worktreePath || run.cwd;
    const snap = captureWorkspaceDiff(target);
    if (!snap.isGit) return { ok: false, error: '当前工作目录不是 Git 仓库，无法刷新 Diff。' };
    this.store.updateRun(
      runId,
      (r) => {
        r.rawDiff = snap.diff;
        r.diffFiles = parseUnifiedDiffFiles(snap.diff);
      },
      { persist: true },
    );
    return { ok: true, files: this.store.getRun(runId)?.diffFiles || [], stat: snap.stat };
  }

  /**
   * 3-trigger session window shift: creates a fresh clean thread with distilled handoff
   * OR triggers native `thread/compact/start`.
   */
  async handleWindowAction(runId, action = 'compact') {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, error: 'Run not found' };
    if (action === 'compact' || action === 'fork') {
      const label = action === 'fork' ? '分叉线程' : '压缩上下文';
      if (!run.threadId || run.executor !== 'codex') {
        return { ok: false, error: label + '需要有效的 Codex 线程。' };
      }
      try {
        if (action === 'fork') {
          const forked = await this.codex.forkThread({ threadId: run.threadId, cwd: run.worktreePath || run.cwd });
          if (!forked?.id) throw new Error('Codex 未返回分叉线程 ID');
          const forkedRun = this.store.createRun({
            cwd: run.cwd,
            kind: 'fork',
            title: '[分叉] ' + run.title,
            prompt: run.prompt,
            model: run.model,
            effort: run.effort,
            modelProvider: run.modelProvider,
            speed: run.speed,
            sandbox: run.sandbox,
            worktreePath: run.worktreePath,
            branch: run.branch,
            roundNumber: run.roundNumber,
            threadId: forked.id,
          });
          this.store.updateRun(forkedRun.runId, (r) => {
            r.status = 'completed';
            r.phase = 'completed';
            r.endedAt = r.startedAt;
          }, { persist: true });
          return { ok: true, action, threadId: forked.id, runId: forkedRun.runId };
        }
        await this.codex.compactThread(run.threadId, { cwd: run.worktreePath || run.cwd, sandbox: run.sandbox });
        this.store.updateRun(runId, (r) => {
          r.steps.push({
            id: 'compact-' + Date.now(),
            type: 'note',
            title: '已手动触发 Codex 原生上下文压缩（thread/compact/start）',
            status: 'completed',
            startedAt: new Date().toISOString(),
          });
        }, { persist: true });
        return { ok: true, action, threadId: run.threadId };
      } catch (err) {
        return {
          ok: false,
          error: label + '失败：' + (err?.message || String(err)) + '。如原线程为临时会话，请在设置中关闭「临时会话」，再发起新派单后重试。',
        };
      }
    }
    if (action === 'apply_worktree' && run.worktreePath) {
      const applied = applyWorktreeToMain(run.cwd, run.worktreePath);
      this.store.updateRun(
        runId,
        (r) => {
          r.steps.push({
            id: `wt-apply-${Date.now()}`,
            type: 'note',
            title: `已将隔离工作副本改动合并回主分支 (${run.branch})`,
            status: 'completed',
            startedAt: new Date().toISOString(),
          });
        },
        { persist: true },
      );
      return { ok: true, action: 'apply_worktree', ...applied };
    }
    if (action === 'prune_worktree' && run.worktreePath) {
      const pruned = pruneWorktree(run.cwd, run.worktreePath, { deleteBranch: true, force: true });
      this.store.updateRun(
        runId,
        (r) => {
          r.worktreePath = '';
        },
        { persist: true },
      );
      return { ok: true, action: 'prune_worktree', ...pruned };
    }
    return { ok: false, error: `Unsupported window action: ${action}` };
  }
}
