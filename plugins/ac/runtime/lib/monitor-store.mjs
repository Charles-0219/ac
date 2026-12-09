/**
 * Persistent Visual Monitor Store, Smart Progress Estimator, Session Health Checker,
 * Inline Diff Review Store, and 7-Day Telemetry Engine for AC v0.3.0.
 *
 * Zero external dependencies. Atomic JSON writes + append-only JSONL telemetry.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe, resolveDataDir } from './state.mjs';

export const DEFAULT_MONITOR_SETTINGS = Object.freeze({
  settingsVersion: 2,
  preferredExecutor: 'codex', // 'codex' | 'claude' | 'auto'
  codexSpeed: 'inherit', // 'inherit' | 'fast' | 'standard'
  codexModel: '', // '' = follow local codex config
  codexEffort: 'inherit', // 'inherit' | 'auto' | 'low' | 'medium' | 'high' | 'xhigh'
  claudeModel: '',
  defaultSandbox: 'workspace-write', // 'workspace-write' | 'read-only' | 'danger-full-access'
  approvalPolicy: 'never', // 'never' | 'on-request'
  ephemeralThreads: false,
  theme: 'auto', // 'auto' | 'light' | 'dark'
  lang: 'zh', // 'zh' | 'en'
  autoFollow: true,
  viewMode: 'monitor', // 'monitor' | 'terminal'
});

const PHASE_BASE_PROGRESS = {
  queued: 2,
  connecting: 6,
  thinking: 18,
  editing: 48,
  executing: 72,
  reviewing: 78,
  summarizing: 94,
  waiting_user: 62,
  completed: 100,
  failed: 100,
  cancelled: 100,
};

const DEFAULT_MEDIAN_MS = {
  low: 22_000,
  medium: 55_000,
  high: 110_000,
  xhigh: 180_000,
  auto: 65_000,
};

const MAX_STORED_RUNS = 120;
const MAX_STEP_OUTPUT_CHARS = 18_000;
const MAX_DIFF_CHARS = 120_000;

function nowIso() {
  return new Date().toISOString();
}

function truncateText(text, maxChars = MAX_STEP_OUTPUT_CHARS) {
  const s = String(text || '');
  if (s.length <= maxChars) return { text: s, truncated: false, totalChars: s.length };
  return {
    text: `${s.slice(0, maxChars)}\n... [truncated ${s.length - maxChars} chars]`,
    truncated: true,
    totalChars: s.length,
  };
}

/**
 * Parses unified diff text into per-file blocks with addition/deletion counts.
 */
export function parseUnifiedDiffFiles(diffText) {
  const raw = String(diffText || '').trim();
  if (!raw) return [];
  const files = [];
  const chunks = raw.split(/^diff --git /m).filter((c) => c.trim());
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const header = lines[0] || '';
    const m = header.match(/a\/(.+?)\s+b\/(.+)$/);
    let filePath = m ? m[2] : '';
    let kind = 'modify';
    let additions = 0;
    let deletions = 0;
    for (const line of lines.slice(1)) {
      if (line.startsWith('new file mode')) kind = 'add';
      else if (line.startsWith('deleted file mode')) kind = 'delete';
      else if (line.startsWith('rename from ')) kind = 'rename';
      else if (!filePath && line.startsWith('+++ b/')) filePath = line.slice(6).trim();
      else if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
      else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
    }
    if (!filePath) continue;
    const bounded = truncateText(`diff --git ${chunk}`, 36_000);
    files.push({
      path: filePath,
      kind,
      additions,
      deletions,
      diff: bounded.text,
      truncated: bounded.truncated,
    });
  }
  return files;
}

/**
 * Evaluates 3-trigger session health (inspired by antigravity-codex-commander):
 *  1. Compactions >= 4 -> recommend fresh window handoff
 *  2. Context >= 150K (or >= 65% of model context window) -> warn / shift at phase boundary
 *  3. Cold cache (idle >= 10m with > 150K) or sharp cache-hit drop (< 50% on multi-turn)
 */
export function evaluateSessionHealth(run) {
  const usage = run?.tokenUsage || {};
  const compactions = Number(usage.compactions || 0);
  const ctxTokens = Number(usage.lastInputTokens || usage.inputTokens || 0);
  const ctxWindow = Number(usage.modelContextWindow || 258_000);
  const ctxRatio = ctxWindow > 0 ? ctxTokens / ctxWindow : 0;
  const cacheHitRate = typeof usage.cacheHitRate === 'number' ? usage.cacheHitRate : null;
  const idleMs = run?.updatedAt ? Math.max(0, Date.now() - Date.parse(run.updatedAt)) : 0;

  const reasons = [];
  let level = 'ok';

  if (compactions >= 4) {
    level = 'shift';
    reasons.push(`累计压缩已达 ${compactions} 次，建议趁 Prompt Cache 热态写交接单并换新窗口`);
  }
  if (ctxTokens >= 150_000 || ctxRatio >= 0.68) {
    if (level === 'ok') level = 'warn';
    reasons.push(`上下文占用 ${Math.round(ctxTokens / 1000)}K (${Math.round(ctxRatio * 100)}%)，跨阶段时建议换新窗口`);
  }
  if (idleMs >= 10 * 60_000 && ctxTokens >= 150_000) {
    level = 'shift';
    reasons.push('会话空闲超过 10 分钟且上下文 >150K，冷缓存重续成本高，建议开新窗');
  } else if (cacheHitRate !== null && ctxTokens >= 20_000 && cacheHitRate < 0.5) {
    if (level === 'ok') level = 'warn';
    reasons.push(`Prompt 缓存命中率偏低 (${Math.round(cacheHitRate * 100)}%)`);
  }

  return { level, reasons, ctxRatio: Number(ctxRatio.toFixed(3)), compactions };
}

/**
 * Computes a smooth, realistic, monotonically non-decreasing progress percentage (0-100)
 * combining real Codex plan steps, current phase weight, tool activity, and median duration.
 */
export function computeEstimatedProgress(run, medianDurationMs = 60_000) {
  if (!run) return 0;
  if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
    return 100;
  }
  const prev = Number(run.estimatedProgress || 0);

  // 1. If Codex emitted explicit plan steps, use them as the strongest progress signal
  let planSignal = 0;
  if (Array.isArray(run.plan) && run.plan.length > 0) {
    const done = run.plan.filter((p) => p.status === 'completed').length;
    const active = run.plan.filter((p) => p.status === 'inProgress').length;
    planSignal = Math.round(((done + active * 0.45) / run.plan.length) * 86) + 8;
  }

  // 2. Phase + activity baseline
  const phaseBase = PHASE_BASE_PROGRESS[run.phase] ?? 12;
  const cmdDone = (run.steps || []).filter((s) => s.type === 'command' && s.status === 'completed').length;
  const fileCount = (run.diffFiles || []).length;
  const activityBoost = Math.min(24, cmdDone * 5 + fileCount * 4 + (run.streamText ? 6 : 0));

  // 3. Smooth asymptotic time progress against historical median (never reaches 97% on time alone)
  const elapsedMs = run.startedAt ? Math.max(0, Date.now() - Date.parse(run.startedAt)) : 0;
  const tau = Math.max(15_000, Number(medianDurationMs || 60_000));
  const timeSignal = Math.round(88 * (1 - Math.exp(-elapsedMs / tau)));

  const raw = Math.max(phaseBase + Math.min(12, activityBoost), planSignal, Math.min(phaseBase + 22, timeSignal));
  const capped = Math.min(run.phase === 'summarizing' ? 97 : 94, Math.max(4, raw));
  return Math.max(prev, capped);
}

/**
 * Produces concise Chinese + English stage label matching the visual progress header.
 */
export function buildPhaseLabel(run) {
  const cmds = (run.steps || []).filter((s) => s.type === 'command');
  const runningCmds = cmds.filter((s) => s.status === 'running' || s.status === 'inProgress');
  const files = (run.diffFiles || []).length;

  if (run.status === 'waiting_user' || (run.pendingInteractions || []).length > 0) {
    const first = run.pendingInteractions[0];
    return {
      zh: first?.kind === 'user_input' ? '等你回复 · Codex 提出问题' : '等待审批 · 需要你的确认',
      en: first?.kind === 'user_input' ? 'Waiting for reply · Codex asked a question' : 'Approval required',
    };
  }
  if (run.status === 'completed') {
    return {
      zh: `已完成${cmds.length ? ` · ${cmds.length} 条命令` : ''}${files ? ` · ${files} 个文件` : ''}`,
      en: `Completed${cmds.length ? ` · ${cmds.length} cmd(s)` : ''}${files ? ` · ${files} file(s)` : ''}`,
    };
  }
  if (run.status === 'cancelled') {
    return { zh: '已中止本单', en: 'Cancelled' };
  }
  if (run.status === 'failed') {
    return { zh: '执行失败', en: 'Failed' };
  }
  if (run.phase === 'reviewing') {
    const r = run.orchestration?.round || 1;
    return { zh: `对抗审查第 ${r} 轮`, en: `Adversarial review · Round ${r}` };
  }
  if (runningCmds.length > 0) {
    return {
      zh: `等待命令结果 · ${cmds.length} 条命令`,
      en: `Running command · ${cmds.length} total`,
    };
  }
  if (run.phase === 'editing' || files > 0) {
    return {
      zh: `修改代码 · ${Math.max(1, files)} 个文件`,
      en: `Editing code · ${Math.max(1, files)} file(s)`,
    };
  }
  if (run.phase === 'summarizing') {
    return { zh: '正在整理执行结果', en: 'Summarizing results' };
  }
  if (run.phase === 'connecting' || run.status === 'queued') {
    return { zh: '正在连接执行器', en: 'Connecting to executor' };
  }
  return { zh: '深度思考与规划中', en: 'Thinking & planning' };
}

export class MonitorStore {
  constructor(dataDir = resolveDataDir()) {
    this.dataDir = dataDir;
    this.baseDir = path.join(dataDir, 'monitor');
    this.runsDir = path.join(this.baseDir, 'runs');
    this.indexPath = path.join(this.baseDir, 'index.json');
    this.settingsPath = path.join(this.baseDir, 'settings.json');
    this.telemetryPath = path.join(this.baseDir, 'telemetry.jsonl');

    fs.mkdirSync(this.runsDir, { recursive: true, mode: 0o700 });

    this.seq = 1;
    this.settings = this._loadSettings();
    this.runs = new Map(); // runId -> run object
    this._idempotencyMap = new Map(); // clientRequestId -> runId
    this._loadPersistedRuns();
  }

  _bump() {
    this.seq += 1;
    return this.seq;
  }

  _loadSettings() {
    const saved = readJsonSafe(this.settingsPath);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { ...DEFAULT_MONITOR_SETTINGS };
    const settings = { ...DEFAULT_MONITOR_SETTINGS, ...saved };
    if (!(Number(saved.settingsVersion) >= DEFAULT_MONITOR_SETTINGS.settingsVersion)) {
      if (saved.codexEffort === 'auto') settings.codexEffort = 'inherit';
      if (saved.ephemeralThreads === true) settings.ephemeralThreads = false;
      settings.settingsVersion = DEFAULT_MONITOR_SETTINGS.settingsVersion;
      atomicWriteJson(this.settingsPath, settings, 0o600);
    }
    return settings;
  }

  getSettings() {
    return { ...this.settings };
  }

  updateSettings(patch = {}) {
    const allowed = new Set(Object.keys(DEFAULT_MONITOR_SETTINGS));
    const next = { ...this.settings };
    for (const [k, v] of Object.entries(patch || {})) {
      if (k !== 'settingsVersion' && allowed.has(k) && v !== undefined) {
        next[k] = v;
      }
    }
    next.settingsVersion = DEFAULT_MONITOR_SETTINGS.settingsVersion;
    atomicWriteJson(this.settingsPath, next, 0o600);
    this.settings = next;
    this._bump();
    return { ...next };
  }

  _runFilePath(runId) {
    return path.join(this.runsDir, `${runId}.json`);
  }

  _loadPersistedRuns() {
    const index = readJsonSafe(this.indexPath, { order: [] });
    const ids = Array.isArray(index?.order) ? index.order.slice(0, MAX_STORED_RUNS) : [];
    for (const id of ids) {
      const r = readJsonSafe(this._runFilePath(id), null);
      if (!r || !r.runId) continue;
      // On server restart, any non-terminal runs from a previous process are marked interrupted
      if (['queued', 'connecting', 'running', 'waiting_user'].includes(r.status)) {
        r.status = 'failed';
        r.phase = 'failed';
        r.error = r.error || 'MCP server restarted before turn completed (check workspace git status).';
        r.endedAt = r.endedAt || nowIso();
        r.pendingInteractions = [];
        r.phaseLabel = buildPhaseLabel(r);
        this._persistRun(r);
      }
      this.runs.set(r.runId, r);
      if (r.clientRequestId) this._idempotencyMap.set(r.clientRequestId, r.runId);
    }
  }

  _persistRun(run) {
    try {
      atomicWriteJson(this._runFilePath(run.runId), run, 0o600);
      const order = Array.from(this.runs.values())
        .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
        .slice(0, MAX_STORED_RUNS)
        .map((r) => r.runId);
      atomicWriteJson(this.indexPath, { order, updatedAt: nowIso() }, 0o600);
    } catch {
      // non-fatal persistence fallback
    }
  }

  /**
   * Checks idempotency key or active duplicate prompt to prevent accidental double-dispatch.
   */
  findDuplicateRun({ clientRequestId = '', cwd = '', executor = '', prompt = '' } = {}) {
    if (clientRequestId && this._idempotencyMap.has(clientRequestId)) {
      const existing = this.runs.get(this._idempotencyMap.get(clientRequestId));
      if (existing) return { reason: 'client_request_id', run: existing };
    }
    const normPrompt = String(prompt || '').trim();
    const normCwd = path.resolve(cwd || process.cwd());
    if (normPrompt) {
      for (const run of this.runs.values()) {
        if (
          ['queued', 'connecting', 'running', 'waiting_user'].includes(run.status) &&
          run.executor === executor &&
          path.resolve(run.cwd || '') === normCwd &&
          String(run.prompt || '').trim() === normPrompt
        ) {
          return { reason: 'active_duplicate_prompt', run };
        }
      }
    }
    return null;
  }

  createRun({
    cwd,
    executor = 'codex',
    kind = 'dispatch',
    title = '',
    prompt = '',
    model = '',
    modelProvider = '',
    effort = '',
    speed = 'inherit',
    sandbox = 'workspace-write',
    worktreePath = '',
    branch = '',
    threadId = '',
    roundNumber = 1,
    clientRequestId = '',
    strategy = '',
    pinnedSkills = [],
  }) {
    const runId = `run-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const projectName = path.basename(resolvedCwd) || resolvedCwd;
    const cleanTitle =
      String(title || prompt || kind)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 84) || `${executor} task`;

    const routeLabel =
      executor === 'orchestrate'
        ? `Antigravity → 三方编排 (${strategy || 'auto'})`
        : executor === 'claude'
          ? 'Antigravity → Claude'
          : 'Antigravity → Codex';

    const run = {
      runId,
      clientRequestId: clientRequestId || '',
      cwd: resolvedCwd,
      projectName,
      worktreePath: worktreePath || '',
      branch: branch || '',
      executor,
      kind,
      strategy: strategy || '',
      title: cleanTitle,
      prompt: String(prompt || ''),
      routeLabel,
      model: model || '',
      modelProvider: modelProvider || '',
      effort: effort || '',
      speed: speed || 'inherit',
      sandbox: sandbox || 'workspace-write',
      threadId: threadId || '',
      turnId: '',
      roundNumber: Number(roundNumber || 1),
      pinnedSkills: Array.isArray(pinnedSkills) ? pinnedSkills : [],
      status: 'connecting',
      phase: 'connecting',
      phaseLabel: { zh: '正在连接执行器', en: 'Connecting to executor' },
      startedAt: nowIso(),
      updatedAt: nowIso(),
      endedAt: null,
      durationMs: 0,
      estimatedProgress: 5,
      plan: [],
      steps: [],
      diffFiles: [],
      rawDiff: '',
      reviewComments: [],
      pendingInteractions: [],
      orchestration: null,
      streamText: '',
      finalOutput: '',
      error: null,
      tokenUsage: {
        inputTokens: 0,
        lastInputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0,
        modelContextWindow: 258_000,
        cacheHitRate: null,
        compactions: 0,
      },
      sessionHealth: { level: 'ok', reasons: [], ctxRatio: 0, compactions: 0 },
    };

    this.runs.set(runId, run);
    if (clientRequestId) this._idempotencyMap.set(clientRequestId, runId);
    this._persistRun(run);
    this._bump();
    return run;
  }

  getRun(runId) {
    return this.runs.get(runId) || null;
  }

  deleteRun(runId) {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, error: 'Run not found' };
    if (['queued', 'connecting', 'running', 'waiting_user'].includes(run.status)) {
      return { ok: false, error: 'Cannot delete an active run; stop it first.' };
    }
    this.runs.delete(runId);
    try {
      fs.unlinkSync(this._runFilePath(runId));
    } catch {}
    const order = Array.from(this.runs.values())
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
      .map((r) => r.runId);
    atomicWriteJson(this.indexPath, { order, updatedAt: nowIso() }, 0o600);
    this._bump();
    return { ok: true, deleted: runId };
  }

  updateRun(runId, mutatorFn, { persist = false } = {}) {
    const run = this.runs.get(runId);
    if (!run) return null;
    mutatorFn(run);
    run.updatedAt = nowIso();
    run.durationMs = run.endedAt
      ? Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt))
      : Math.max(0, Date.now() - Date.parse(run.startedAt));
    run.phaseLabel = buildPhaseLabel(run);
    run.estimatedProgress = computeEstimatedProgress(run, this.getMedianDurationMs(run.executor, run.effort));
    run.sessionHealth = evaluateSessionHealth(run);
    if (persist) this._persistRun(run);
    this._bump();
    return run;
  }

  /**
   * Ingests a raw official `codex app-server` notification and updates the run timeline.
   */
  ingestCodexNotification(runId, method, params = {}) {
    return this.updateRun(
      runId,
      (run) => {
        if (method === 'thread/started' && params?.thread?.id) {
          run.threadId = String(params.thread.id);
          if (params.thread.model && !run.model) run.model = String(params.thread.model);
        } else if (method === 'turn/started') {
          if (params?.turn?.id) run.turnId = String(params.turn.id);
          run.status = 'running';
          run.phase = 'thinking';
        } else if (method === 'turn/plan/updated') {
          if (Array.isArray(params?.plan)) {
            run.plan = params.plan.map((p) => ({
              step: String(p.step || ''),
              status: String(p.status || 'pending'),
            }));
          }
          if (params?.explanation) {
            this._upsertThoughtStep(run, 'plan-note', String(params.explanation));
          }
        } else if (method === 'item/started' && params?.item) {
          const item = params.item;
          const itemId = String(item.id || `step-${run.steps.length + 1}`);
          if (item.type === 'commandExecution') {
            run.status = 'running';
            run.phase = 'executing';
            this._upsertStep(run, {
              id: itemId,
              type: 'command',
              command: String(item.command || ''),
              cwd: String(item.cwd || run.cwd),
              status: 'running',
              startedAt: params.startedAtMs ? new Date(params.startedAtMs).toISOString() : nowIso(),
              durationMs: 0,
              exitCode: null,
              output: '',
            });
          } else if (item.type === 'fileChange') {
            run.status = 'running';
            run.phase = 'editing';
            const changes = Array.isArray(item.changes) ? item.changes : [];
            const paths = changes.map((c) => c.path).filter(Boolean);
            this._upsertStep(run, {
              id: itemId,
              type: 'file',
              title: paths.length ? `编辑 ${paths.join(', ')}` : '修改文件',
              paths,
              status: 'running',
              startedAt: nowIso(),
            });
          } else if (item.type === 'reasoning') {
            run.status = 'running';
            if (run.phase === 'connecting') run.phase = 'thinking';
            const summaryText = Array.isArray(item.summary) ? item.summary.join('\n') : String(item.summary || '');
            if (summaryText) this._upsertThoughtStep(run, itemId, summaryText);
          } else if (item.type === 'agentMessage') {
            run.status = 'running';
            run.agentMessageId = itemId;
            run.agentMessagePhase = item.phase || '';
            run.streamText = '';
            if (run.agentMessagePhase === 'final_answer') run.phase = 'summarizing';
          } else if (item.type === 'contextCompaction') {
            run.tokenUsage.compactions = Number(run.tokenUsage.compactions || 0) + 1;
            this._upsertStep(run, {
              id: itemId,
              type: 'note',
              title: `上下文自动压缩（第 ${run.tokenUsage.compactions} 次）`,
              status: 'completed',
              startedAt: nowIso(),
            });
          }
        } else if (method === 'item/commandExecution/outputDelta') {
          const itemId = String(params.itemId || '');
          const step = run.steps.find((s) => s.id === itemId);
          if (step) {
            const merged = truncateText((step.output || '') + String(params.delta || ''));
            step.output = merged.text;
            step.truncated = merged.truncated;
          }
        } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
          const itemId = String(params.itemId || 'reasoning');
          const existing = run.steps.find((s) => s.id === itemId && s.type === 'thought');
          const nextText = (existing?.text || '') + String(params.delta || '');
          this._upsertThoughtStep(run, itemId, nextText);
        } else if (method === 'item/agentMessage/delta') {
          run.status = 'running';
          if (params.itemId && run.agentMessageId !== params.itemId) {
            run.agentMessageId = params.itemId;
            run.agentMessagePhase = '';
            run.streamText = '';
          }
          run.streamText = (run.streamText || '') + String(params.delta || '');
        } else if (method === 'item/completed' && params?.item) {
          const item = params.item;
          const itemId = String(item.id || '');
          if (item.type === 'commandExecution') {
            const st = String(item.status || 'completed').toLowerCase();
            const out = truncateText(item.aggregatedOutput ?? '');
            this._upsertStep(run, {
              id: itemId,
              type: 'command',
              command: String(item.command || ''),
              status: st === 'failed' || st === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0) ? 'failed' : 'completed',
              exitCode: typeof item.exitCode === 'number' ? item.exitCode : 0,
              durationMs: Number(item.durationMs || 0),
              completedAt: nowIso(),
              ...(item.aggregatedOutput !== undefined ? { output: out.text, truncated: out.truncated } : {}),
            });
          } else if (item.type === 'fileChange') {
            const changes = Array.isArray(item.changes) ? item.changes : [];
            const paths = changes.map((c) => c.path).filter(Boolean);
            this._upsertStep(run, {
              id: itemId,
              type: 'file',
              title: paths.length ? `已修改 ${paths.join(', ')}` : '文件修改完成',
              paths,
              status: item.status === 'failed' ? 'failed' : 'completed',
              completedAt: nowIso(),
            });
            for (const c of changes) {
              if (!c?.path) continue;
              const diffLines = String(c.diff || '').split(/\r?\n/);
              let additions = 0;
              let deletions = 0;
              for (const l of diffLines) {
                if (l.startsWith('+') && !l.startsWith('+++')) additions += 1;
                else if (l.startsWith('-') && !l.startsWith('---')) deletions += 1;
              }
              const idx = run.diffFiles.findIndex((f) => f.path === c.path);
              const fileEntry = {
                path: c.path,
                kind: typeof c.kind === 'string' ? c.kind : c.kind?.type || 'modify',
                additions,
                deletions,
                diff: truncateText(c.diff || '', 36_000).text,
              };
              if (idx >= 0) run.diffFiles[idx] = fileEntry;
              else run.diffFiles.push(fileEntry);
            }
          } else if (item.type === 'agentMessage') {
            if (typeof item.text === 'string' && item.text.length > 0) {
              const phase = item.phase || (run.agentMessageId === itemId ? run.agentMessagePhase : '');
              run.streamText = item.text;
              if (phase !== 'commentary') run.finalOutput = item.text;
              if (phase === 'final_answer') run.phase = 'summarizing';
            }
          } else if (item.type === 'reasoning') {
            const txt = Array.isArray(item.summary) && item.summary.length > 0
              ? item.summary.join('\n')
              : Array.isArray(item.content) ? item.content.join('\n') : '';
            if (txt) this._upsertThoughtStep(run, itemId, txt);
          }
        } else if (method === 'turn/diff/updated' && typeof params?.diff === 'string') {
          const bounded = truncateText(params.diff, MAX_DIFF_CHARS);
          run.rawDiff = bounded.text;
          const parsed = parseUnifiedDiffFiles(bounded.text);
          if (parsed.length > 0) run.diffFiles = parsed;
        } else if (method === 'thread/tokenUsage/updated' && params?.tokenUsage) {
          const tu = params.tokenUsage;
          const total = tu.total || {};
          const last = tu.last || {};
          const lastInput = Number(last.inputTokens || 0);
          const lastCached = Number(last.cachedInputTokens || 0);
          const totalInput = Number(total.inputTokens || 0);
          const totalCached = Number(total.cachedInputTokens || 0);
          const denom = lastInput > 0 ? lastInput : totalInput;
          const numer = lastInput > 0 ? lastCached : totalCached;
          run.tokenUsage = {
            ...run.tokenUsage,
            inputTokens: totalInput,
            lastInputTokens: lastInput,
            cachedInputTokens: totalCached,
            outputTokens: Number(total.outputTokens || 0),
            reasoningOutputTokens: Number(total.reasoningOutputTokens || 0),
            totalTokens: Number(total.totalTokens || 0),
            modelContextWindow: Number(tu.modelContextWindow || run.tokenUsage.modelContextWindow || 258_000),
            cacheHitRate: denom > 0 ? Number((numer / denom).toFixed(3)) : run.tokenUsage.cacheHitRate,
          };
        } else if (method === 'thread/compacted') {
          run.tokenUsage.compactions = Number(run.tokenUsage.compactions || 0) + 1;
        } else if (method === 'ac/safety_declined') {
          this._upsertStep(run, {
            id: `guard-${Date.now()}`,
            type: 'note',
            title: `安全护栏已自动拦截高危命令：${params.command || ''} (${params.reason || ''})`,
            status: 'failed',
            startedAt: nowIso(),
          });
        }
      },
      { persist: method === 'turn/completed' || method === 'item/completed' },
    );
  }

  _upsertThoughtStep(run, id, text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    const bounded = truncateText(clean, 2000).text;
    const existing = run.steps.find((s) => s.id === id && s.type === 'thought');
    if (existing) {
      existing.text = bounded;
      existing.updatedAt = nowIso();
    } else {
      run.steps.push({
        id,
        type: 'thought',
        text: bounded,
        status: 'completed',
        startedAt: nowIso(),
      });
    }
  }

  _upsertStep(run, patch) {
    const idx = run.steps.findIndex((s) => s.id === patch.id);
    if (idx >= 0) {
      run.steps[idx] = { ...run.steps[idx], ...patch };
    } else {
      run.steps.push(patch);
    }
  }

  addInteraction(runId, entry) {
    return this.updateRun(
      runId,
      (run) => {
        run.status = 'waiting_user';
        run.phase = 'waiting_user';
        if (!run.pendingInteractions.some((i) => i.interactionId === entry.interactionId)) {
          run.pendingInteractions.push({
            interactionId: entry.interactionId,
            kind: entry.kind,
            title: entry.title,
            command: entry.command,
            reason: entry.reason,
            questions: entry.questions || [],
            options: entry.options || [],
            createdAt: entry.createdAt,
          });
        }
      },
      { persist: true },
    );
  }

  resolveInteraction(runId, interactionId, userReplySummary = '') {
    return this.updateRun(
      runId,
      (run) => {
        run.pendingInteractions = run.pendingInteractions.filter((i) => i.interactionId !== interactionId);
        if (userReplySummary) {
          run.steps.push({
            id: `reply-${Date.now()}`,
            type: 'steer',
            title: '我的回复（已送达）',
            text: userReplySummary,
            status: 'completed',
            startedAt: nowIso(),
          });
        }
        if (run.status === 'waiting_user' && run.pendingInteractions.length === 0) {
          run.status = 'running';
          run.phase = 'executing';
        }
      },
      { persist: true },
    );
  }

  recordSteer(runId, text) {
    return this.updateRun(
      runId,
      (run) => {
        run.steps.push({
          id: `steer-${Date.now()}`,
          type: 'steer',
          title: '中途纠偏（Steer 已注入）',
          text: String(text || ''),
          status: 'completed',
          startedAt: nowIso(),
        });
      },
      { persist: true },
    );
  }

  addReviewComment(runId, { filePath, line, side = 'new', text }) {
    const comment = {
      id: `cmt-${crypto.randomBytes(3).toString('hex')}`,
      path: String(filePath || ''),
      line: Number(line || 1),
      side,
      text: String(text || '').trim(),
      createdAt: nowIso(),
      resolved: false,
    };
    this.updateRun(
      runId,
      (run) => {
        run.reviewComments = Array.isArray(run.reviewComments) ? run.reviewComments : [];
        run.reviewComments.push(comment);
      },
      { persist: true },
    );
    return comment;
  }

  deleteReviewComment(runId, commentId) {
    return this.updateRun(
      runId,
      (run) => {
        run.reviewComments = (run.reviewComments || []).filter((c) => c.id !== commentId);
      },
      { persist: true },
    );
  }

  markCommentsResolved(runId, commentIds) {
    return this.updateRun(
      runId,
      (run) => {
        for (const c of run.reviewComments || []) {
          if (!commentIds || commentIds.has(c.id)) c.resolved = true;
        }
      },
      { persist: true },
    );
  }

  completeRun(
    runId,
    { status = 'completed', output = '', error = null, diffText = '', sessionId = '', orchestration = null, model = '', tokenUsage = null, costUsd = undefined } = {},
  ) {
    const run = this.updateRun(
      runId,
      (r) => {
        r.status = status;
        r.phase = status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed';
        r.endedAt = nowIso();
        r.pendingInteractions = [];
        if (sessionId && !r.threadId) r.threadId = sessionId;
        if (model && !r.model) r.model = String(model);
        if (typeof costUsd === 'number' && Number.isFinite(costUsd)) r.costUsd = Number(costUsd.toFixed(6));
        if (tokenUsage && typeof tokenUsage === 'object') {
          r.tokenUsage = {
            ...(r.tokenUsage || {}),
            ...tokenUsage,
            compactions: r.tokenUsage?.compactions || 0,
          };
          r.sessionHealth = evaluateSessionHealth(r);
        }
        if (output) {
          r.finalOutput = output;
          r.streamText = output;
        }
        if (error) r.error = String(error);
        if (diffText) {
          const bounded = truncateText(diffText, MAX_DIFF_CHARS);
          r.rawDiff = bounded.text;
          const parsed = parseUnifiedDiffFiles(bounded.text);
          if (parsed.length > 0) r.diffFiles = parsed;
        }
        if (orchestration) r.orchestration = orchestration;
      },
      { persist: true },
    );
    if (run) {
      this._appendTelemetry(run);
    }
    return run;
  }

  _appendTelemetry(run) {
    try {
      const entry = {
        ts: run.endedAt || nowIso(),
        runId: run.runId,
        projectName: run.projectName,
        executor: run.executor,
        kind: run.kind,
        model: run.model || 'default',
        effort: run.effort || 'medium',
        speed: run.speed || 'inherit',
        status: run.status,
        durationMs: run.durationMs || 0,
        totalTokens: run.tokenUsage?.totalTokens || 0,
        cachedTokens: run.tokenUsage?.cachedInputTokens || 0,
        cacheHitRate: run.tokenUsage?.cacheHitRate ?? null,
        costUsd: typeof run.costUsd === 'number' ? run.costUsd : 0,
        commands: (run.steps || []).filter((s) => s.type === 'command').length,
        filesChanged: (run.diffFiles || []).length,
      };
      fs.appendFileSync(this.telemetryPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // ignore telemetry write errors
    }
  }

  readTelemetry({ days = 7 } = {}) {
    const cutoff = Date.now() - days * 86_400_000;
    const entries = [];
    try {
      if (fs.existsSync(this.telemetryPath)) {
        const lines = fs.readFileSync(this.telemetryPath, 'utf8').split(/\r?\n/).filter(Boolean);
        for (const l of lines.slice(-2000)) {
          try {
            const obj = JSON.parse(l);
            if (Date.parse(obj.ts || '') >= cutoff) entries.push(obj);
          } catch {}
        }
      }
    } catch {}

    // Group by day (YYYY-MM-DD) for 7-day bar chart
    const dailyMap = new Map();
    for (let i = days - 1; i >= 0; i -= 1) {
      const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      dailyMap.set(d, { date: d, calls: 0, tokens: 0, completed: 0, failed: 0 });
    }
    const modelMatrix = new Map();
    let totalDurationMs = 0;
    let totalTokens = 0;
    let completedCount = 0;

    for (const e of entries) {
      const day = String(e.ts || '').slice(0, 10);
      if (dailyMap.has(day)) {
        const bucket = dailyMap.get(day);
        bucket.calls += 1;
        bucket.tokens += Number(e.totalTokens || 0);
        if (e.status === 'completed') bucket.completed += 1;
        else bucket.failed += 1;
      }
      totalDurationMs += Number(e.durationMs || 0);
      totalTokens += Number(e.totalTokens || 0);
      if (e.status === 'completed') completedCount += 1;

      const key = `${e.executor}/${e.model || 'default'}/${e.effort || 'medium'}`;
      const row = modelMatrix.get(key) || {
        key,
        executor: e.executor,
        model: e.model || 'default',
        effort: e.effort || 'medium',
        calls: 0,
        completed: 0,
        totalDurationMs: 0,
        totalTokens: 0,
      };
      row.calls += 1;
      if (e.status === 'completed') row.completed += 1;
      row.totalDurationMs += Number(e.durationMs || 0);
      row.totalTokens += Number(e.totalTokens || 0);
      modelMatrix.set(key, row);
    }

    return {
      days,
      totalCalls: entries.length,
      successRate: entries.length > 0 ? Number((completedCount / entries.length).toFixed(3)) : 1,
      avgDurationMs: entries.length > 0 ? Math.round(totalDurationMs / entries.length) : 0,
      totalTokens,
      daily: Array.from(dailyMap.values()),
      modelMatrix: Array.from(modelMatrix.values())
        .map((r) => ({
          ...r,
          avgDurationMs: r.calls > 0 ? Math.round(r.totalDurationMs / r.calls) : 0,
          successRate: r.calls > 0 ? Number((r.completed / r.calls).toFixed(2)) : 1,
        }))
        .sort((a, b) => b.calls - a.calls)
        .slice(0, 12),
    };
  }

  getExecutorUsageSummary(executor, { days = 7 } = {}) {
    const now = Date.now();
    const todayKey = new Date(now).toISOString().slice(0, 10);
    const cutoff = now - days * 86_400_000;
    const today = { calls: 0, tokens: 0, costUsd: 0 };
    const week = { calls: 0, tokens: 0, costUsd: 0 };
    let latestModel = '';
    const seen = new Set();

    const record = (ts, tokens, costUsd, model, runId) => {
      if (runId && seen.has(runId)) return;
      if (runId) seen.add(runId);
      const t = Date.parse(ts || '');
      if (!Number.isFinite(t) || t < cutoff) return;
      week.calls += 1;
      week.tokens += Number(tokens || 0);
      week.costUsd += Number(costUsd || 0);
      if (String(ts || '').slice(0, 10) === todayKey) {
        today.calls += 1;
        today.tokens += Number(tokens || 0);
        today.costUsd += Number(costUsd || 0);
      }
      if (model && model !== 'default') latestModel = String(model);
    };

    try {
      if (fs.existsSync(this.telemetryPath)) {
        const lines = fs.readFileSync(this.telemetryPath, 'utf8').split(/\r?\n/).filter(Boolean);
        for (const l of lines.slice(-2000)) {
          try {
            const obj = JSON.parse(l);
            if (obj.executor !== executor) continue;
            record(obj.ts, obj.totalTokens, obj.costUsd, obj.model, obj.runId);
          } catch {}
        }
      }
    } catch {}

    for (const r of this.runs.values()) {
      if (r.executor !== executor) continue;
      record(r.endedAt || r.startedAt, r.tokenUsage?.totalTokens, r.costUsd, r.model, r.runId);
    }

    today.costUsd = Number(today.costUsd.toFixed(4));
    week.costUsd = Number(week.costUsd.toFixed(4));
    return { today, week, latestModel };
  }

  getMedianDurationMs(executor, effort = 'medium') {
    const key = String(effort || 'medium').toLowerCase();
    const fallback = DEFAULT_MEDIAN_MS[key] || DEFAULT_MEDIAN_MS.medium;
    const samples = Array.from(this.runs.values())
      .filter((r) => r.status === 'completed' && r.executor === executor && r.durationMs > 3000)
      .map((r) => r.durationMs)
      .sort((a, b) => a - b);
    if (samples.length < 3) return fallback;
    return samples[Math.floor(samples.length / 2)];
  }

  /**
   * Produces a compact snapshot for the MCP App UI (`ac_app_snapshot`, 0 LLM tokens).
   */
  getSnapshot({ cwd = '', activeRunId = '', sinceSeq = 0, includeAllProjects = true } = {}) {
    const normCwd = cwd ? path.resolve(cwd) : '';
    const hasActiveRun = Array.from(this.runs.values()).some((r) =>
      ['queued', 'connecting', 'running', 'waiting_user'].includes(r.status),
    );

    // If nothing changed AND no active run needs elapsed timer/progress tick, return tiny unchanged packet
    if (sinceSeq && Number(sinceSeq) === this.seq && !hasActiveRun) {
      return { unchanged: true, seq: this.seq };
    }

    const sortedRuns = Array.from(this.runs.values()).sort((a, b) =>
      String(b.startedAt || '').localeCompare(String(a.startedAt || '')),
    );
    const filtered = includeAllProjects || !normCwd
      ? sortedRuns
      : sortedRuns.filter((r) => path.resolve(r.cwd || '') === normCwd);

    // Refresh live elapsed timer & paced progress for active runs
    for (const r of filtered) {
      if (['queued', 'connecting', 'running', 'waiting_user'].includes(r.status)) {
        r.durationMs = Math.max(0, Date.now() - Date.parse(r.startedAt));
        r.estimatedProgress = computeEstimatedProgress(r, this.getMedianDurationMs(r.executor, r.effort));
        r.phaseLabel = buildPhaseLabel(r);
      }
    }

    // Sidebar list summaries (lightweight)
    const runSummaries = filtered.slice(0, 60).map((r) => ({
      runId: r.runId,
      cwd: r.cwd,
      projectName: r.projectName,
      executor: r.executor,
      kind: r.kind,
      strategy: r.strategy,
      title: r.title,
      model: r.model,
      effort: r.effort,
      speed: r.speed,
      status: r.status,
      phase: r.phase,
      phaseLabel: r.phaseLabel,
      estimatedProgress: r.estimatedProgress,
      startedAt: r.startedAt,
      updatedAt: r.updatedAt,
      durationMs: r.durationMs,
      roundNumber: r.roundNumber,
      threadId: r.threadId,
      worktreePath: r.worktreePath,
      branch: r.branch,
      pendingCount: (r.pendingInteractions || []).length,
      filesCount: (r.diffFiles || []).length,
      commandsCount: (r.steps || []).filter((s) => s.type === 'command').length,
    }));

    const selectedRun =
      (activeRunId && this.runs.get(activeRunId)) ||
      filtered.find((r) => ['running', 'waiting_user', 'connecting'].includes(r.status)) ||
      filtered[0] ||
      null;

    // Group summaries by project folder for the wide sidebar
    const groupsMap = new Map();
    for (const s of runSummaries) {
      const gKey = s.cwd || s.projectName;
      if (!groupsMap.has(gKey)) {
        groupsMap.set(gKey, {
          cwd: s.cwd,
          projectName: s.projectName,
          activeCount: 0,
          runs: [],
        });
      }
      const g = groupsMap.get(gKey);
      if (['queued', 'connecting', 'running', 'waiting_user'].includes(s.status)) {
        g.activeCount += 1;
      }
      g.runs.push(s);
    }

    return {
      unchanged: false,
      seq: this.seq,
      nowIso: nowIso(),
      cwd: normCwd,
      settings: this.getSettings(),
      groups: Array.from(groupsMap.values()),
      runs: runSummaries,
      activeRun: selectedRun,
    };
  }
}
