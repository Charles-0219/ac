/**
 * Persistent Official OpenAI Codex App-Server Client (`codex app-server --stdio`).
 *
 * Implements the official bidirectional JSON-RPC 2.0 protocol exposed by `codex-cli`:
 *  - Zero external dependencies (pure Node.js stdlib)
 *  - OAuth subscription protection (inherits local `codex login`, strips stray API keys when enabled)
 *  - Full lifecycle: initialize, config/read, model/list, account/rateLimits/read (60s cache)
 *  - Thread & Turn control: thread/start (ephemeral toggle), thread/resume, thread/fork,
 *    thread/compact/start, thread/list, turn/start, turn/steer (mid-turn steering!), turn/interrupt
 *  - Server-initiated interactive requests: commandExecution approval, fileChange approval,
 *    and tool/requestUserInput — surfaced to the visual monitor UI and/or Antigravity host
 *  - Activity-renewing idle watchdog so deep-thinking runs are never falsely terminated
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import readline from 'node:readline';
import {
  buildAgentSpawnEnv,
  checkCommandSafety,
  findBinary,
  resolveModelAlias,
} from './env-auth.mjs';

export class CodexRpcError extends Error {
  constructor(method, error) {
    const code = error?.code ?? -32000;
    const msg = error?.message || String(error || 'Unknown RPC error');
    super(`${method} failed (${code}): ${msg}`);
    this.name = 'CodexRpcError';
    this.method = method;
    this.code = code;
    this.rpcMessage = msg;
    this.data = error?.data;
  }
}

export function normalizeSandboxMode(sandbox = 'workspace-write') {
  const s = String(sandbox || 'workspace-write').trim().toLowerCase();
  if (s === 'read-only' || s === 'readonly') return 'read-only';
  if (s === 'danger-full-access' || s === 'full-access' || s === 'full') return 'danger-full-access';
  return 'workspace-write';
}

export function buildSandboxPolicy(sandbox = 'workspace-write', cwd = '') {
  const mode = normalizeSandboxMode(sandbox);
  if (mode === 'read-only') {
    return { type: 'readOnly', networkAccess: false };
  }
  if (mode === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  return {
    type: 'workspaceWrite',
    ...(cwd ? { writableRoots: [cwd] } : {}),
    networkAccess: false,
  };
}

export function normalizeRateLimitsPayload(raw) {
  if (!raw || typeof raw !== 'object') {
    return { available: false, fetchedAt: new Date().toISOString() };
  }
  const snap = raw.rateLimits || raw;
  const mapWindow = (win, fallbackMins) => {
    if (!win || typeof win !== 'object') return null;
    const usedPercent = Math.max(0, Math.min(100, Number(win.usedPercent ?? 0)));
    const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
    const resetsAtSec = typeof win.resetsAt === 'number' ? win.resetsAt : null;
    const resetsAtIso = resetsAtSec ? new Date(resetsAtSec * 1000).toISOString() : null;
    const windowDurationMins = typeof win.windowDurationMins === 'number' ? win.windowDurationMins : fallbackMins;
    return {
      usedPercent,
      remainingPercent,
      resetsAtSec,
      resetsAtIso,
      windowDurationMins,
    };
  };

  const creditsRaw = snap.credits || null;
  const resetCredits = Array.isArray(raw.rateLimitResetCredits) ? raw.rateLimitResetCredits : [];
  const availableResetCredits = resetCredits.filter((c) => !c?.status || c.status === 'available').length;

  return {
    available: true,
    fetchedAt: new Date().toISOString(),
    planType: snap.planType || 'unknown',
    limitName: snap.limitName || null,
    ordinaryUsageAllowed: raw.ordinaryUsageAllowed !== false,
    rateLimitReachedType: snap.rateLimitReachedType || null,
    primary: mapWindow(snap.primary, 300),
    secondary: mapWindow(snap.secondary, 10080),
    credits: creditsRaw
      ? {
          hasCredits: Boolean(creditsRaw.hasCredits),
          unlimited: Boolean(creditsRaw.unlimited),
          balance: creditsRaw.balance ?? null,
        }
      : null,
    resetCreditsCount: availableResetCredits,
  };
}

export function buildUserInputArray(text, { localImages = [], skills = [] } = {}) {
  const input = [];
  if (text !== undefined && text !== null && String(text).length > 0) {
    input.push({ type: 'text', text: String(text), text_elements: [] });
  }
  for (const imgPath of localImages || []) {
    if (imgPath) input.push({ type: 'localImage', path: String(imgPath) });
  }
  for (const sk of skills || []) {
    if (sk?.name && sk?.path) {
      input.push({ type: 'skill', name: String(sk.name), path: String(sk.path) });
    }
  }
  return input;
}

export class CodexAppServerClient extends EventEmitter {
  constructor({ codexBin = '', oauthProtected = true, spawnFn = null } = {}) {
    super();
    this._explicitBin = codexBin;
    this._oauthProtected = oauthProtected;
    this._spawnFn = spawnFn || spawn;
    this._proc = null;
    this._rl = null;
    this._starting = null;
    this._initialized = false;
    this._nextId = 1;
    this._pending = new Map(); // id -> { resolve, reject, timer, method }
    this._pendingInteractions = new Map(); // interactionId -> { id, method, params, threadId, turnId, createdAt }
    this._activeTurns = new Map(); // threadId -> turnController
    this._stderrTail = [];
    this._modelsCache = { data: null, fetchedAt: 0 };
    this._quotaCache = { data: null, fetchedAt: 0 };
    this._configCache = { data: null, fetchedAt: 0, pending: null };
    this._serverInfo = null;
    this._closed = false;

    this._onProcessExit = () => this.close();
    process.once('exit', this._onProcessExit);
  }

  get oauthProtected() {
    return this._oauthProtected;
  }

  setOauthProtected(enabled) {
    const next = Boolean(enabled);
    if (next !== this._oauthProtected) {
      this._oauthProtected = next;
      // Restart lazily on next call if idle
      if (this._activeTurns.size === 0 && this._proc) {
        this.restart().catch(() => {});
      }
    }
  }

  isRunning() {
    return Boolean(this._proc && !this._proc.killed && this._proc.exitCode === null && this._initialized);
  }

  getHealth() {
    const bin = this._explicitBin || findBinary('codex', 'AC_CODEX_BIN');
    return {
      running: this.isRunning(),
      pid: this._proc?.pid || null,
      codexBin: bin || null,
      oauthProtected: this._oauthProtected,
      activeTurns: this._activeTurns.size,
      pendingInteractions: this._pendingInteractions.size,
      serverInfo: this._serverInfo,
      stderrTail: this._stderrTail.slice(-10),
    };
  }

  listPendingInteractions(threadId = '') {
    const list = Array.from(this._pendingInteractions.values()).map((entry) => ({
      interactionId: entry.interactionId,
      method: entry.method,
      kind: entry.kind,
      threadId: entry.threadId,
      turnId: entry.turnId,
      title: entry.title,
      command: entry.command,
      reason: entry.reason,
      questions: entry.questions,
      options: entry.options,
      createdAt: entry.createdAt,
    }));
    return threadId ? list.filter((i) => i.threadId === threadId) : list;
  }

  async ensureStarted() {
    if (this.isRunning()) return;
    if (this._starting) return this._starting;
    this._starting = this._startInternal().finally(() => {
      this._starting = null;
    });
    return this._starting;
  }

  async _startInternal() {
    this._closed = false;
    const codexBin = this._explicitBin || findBinary('codex', 'AC_CODEX_BIN');
    if (!codexBin) {
      throw new Error('Codex CLI (`codex`) not found on PATH. Install with `npm install -g @openai/codex` or set AC_CODEX_BIN.');
    }

    const { env, unsetEnv } = buildAgentSpawnEnv({
      agent: 'codex',
      role: 'writer',
      oauthProtected: this._oauthProtected,
    });
    const childEnv = { ...process.env, ...env };
    for (const k of unsetEnv) delete childEnv[k];

    const proc = this._spawnFn(codexBin, ['app-server', '--stdio'], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this._proc = proc;
    this._initialized = false;
    this._stderrTail = [];

    proc.stderr?.on('data', (chunk) => {
      const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const l of lines) {
        this._stderrTail.push(l);
        if (this._stderrTail.length > 60) this._stderrTail.shift();
      }
    });

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this._rl = rl;
    rl.on('line', (line) => this._handleLine(line));

    proc.on('error', (err) => {
      this._handleProcCrash(err);
    });

    proc.on('exit', (code, signal) => {
      if (this._proc === proc) {
        const err = new Error(`codex app-server exited (code=${code}, signal=${signal || 'none'})`);
        this._handleProcCrash(err);
      }
    });

    // JSON-RPC handshake
    const initResult = await this._sendRpcRaw(
      'initialize',
      {
        clientInfo: {
          name: 'ac-hub',
          title: 'AC Monitor',
          version: '0.3.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
      { timeoutMs: 20_000, allowBeforeInit: true },
    );
    this._serverInfo = initResult || {};
    this._writeJson({ jsonrpc: '2.0', method: 'initialized', params: {} });
    this._initialized = true;
    this.emit('ready', this._serverInfo);
  }

  _handleProcCrash(err) {
    const wasRunning = this._initialized;
    this._initialized = false;
    this._proc = null;
    if (this._rl) {
      try {
        this._rl.close();
      } catch {}
      this._rl = null;
    }

    for (const [, pending] of this._pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pending.clear();

    for (const [id, entry] of this._pendingInteractions) {
      this._pendingInteractions.delete(id);
      this.emit('interaction:resolved', { interactionId: id, threadId: entry.threadId, reason: 'server_exit' });
    }

    for (const [threadId, ctrl] of this._activeTurns) {
      this._activeTurns.delete(threadId);
      ctrl.onCrash(err);
    }

    if (wasRunning && !this._closed) {
      this.emit('disconnected', err);
    }
  }

  _writeJson(obj) {
    if (!this._proc || !this._proc.stdin || this._proc.stdin.destroyed) {
      throw new Error('codex app-server stdin is not writable');
    }
    this._proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _sendRpcRaw(method, params = {}, { timeoutMs = 45_000, allowBeforeInit = false } = {}) {
    if (!allowBeforeInit && !this.isRunning()) {
      throw new Error('codex app-server is not initialized');
    }
    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this._pending.delete(id);
              reject(new Error(`codex app-server RPC timeout (${method} after ${timeoutMs}ms)`));
            }, timeoutMs)
          : null;
      if (timer?.unref) timer.unref();
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this._writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  async request(method, params = {}, { timeoutMs = 45_000 } = {}) {
    await this.ensureStarted();
    return this._sendRpcRaw(method, params, { timeoutMs });
  }

  _handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // 1. Response to one of our ClientRequests
    if ((msg.result !== undefined || msg.error !== undefined) && msg.id !== undefined && !msg.method) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new CodexRpcError(pending.method, msg.error));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. ServerRequest (has BOTH method and id) -> approvals / user input!
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      this._handleServerRequest(msg);
      return;
    }

    // 3. ServerNotification (has method, no id)
    if (msg.method) {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _handleServerRequest(msg) {
    const { id, method, params = {} } = msg;
    const threadId = String(params.threadId || '');
    const turnId = String(params.turnId || '');
    const interactionId = `int-${crypto.randomBytes(4).toString('hex')}`;

    let kind = 'approval';
    let title = 'Codex 请求确认';
    let command = '';
    let reason = String(params.reason || '');
    let questions = [];
    let options = [
      { id: 'accept', label: '允许本次' },
      { id: 'acceptForSession', label: '本会话始终允许' },
      { id: 'decline', label: '拒绝' },
    ];

    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      kind = 'command_approval';
      command = String(params.command || (Array.isArray(params.commandActions) ? params.commandActions.map((a) => a.command || a.type).join(' && ') : ''));
      title = 'Codex 请求执行命令审批';
      // Defense-in-depth: automatically reject hard-destructive commands before bothering user
      const safety = checkCommandSafety(command, { cwd: params.cwd || '' });
      if (!safety.safe) {
        try {
          this._writeJson({ jsonrpc: '2.0', id, result: { decision: 'decline' } });
        } catch {}
        const ctrl = this._activeTurns.get(threadId);
        ctrl?.onNotification?.('ac/safety_declined', { command, reason: safety.reason });
        return;
      }
    } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      kind = 'file_approval';
      title = 'Codex 请求修改文件审批';
      command = String(params.grantRoot || '');
    } else if (method === 'item/tool/requestUserInput') {
      kind = 'user_input';
      title = 'Codex 向你提问';
      questions = Array.isArray(params.questions)
        ? params.questions.map((q, idx) => ({
            id: String(q.id || `q${idx + 1}`),
            header: String(q.header || ''),
            question: String(q.question || q.prompt || ''),
            isOther: Boolean(q.isOther),
            isSecret: Boolean(q.isSecret),
            options: Array.isArray(q.options)
              ? q.options.map((o) => ({
                  label: typeof o === 'string' ? o : String(o.label || o.value || ''),
                  description: typeof o === 'object' && o?.description ? String(o.description) : '',
                }))
              : [],
          }))
        : [];
      options = [];
    } else {
      // Unsupported experimental server request: respond cleanly so app-server never hangs
      try {
        this._writeJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unsupported server request: ${method}` },
        });
      } catch {}
      return;
    }

    const entry = {
      interactionId,
      rpcId: id,
      method,
      kind,
      threadId,
      turnId,
      title,
      command,
      reason,
      questions,
      options,
      params,
      createdAt: new Date().toISOString(),
    };
    this._pendingInteractions.set(interactionId, entry);
    this.emit('interaction:requested', entry);

    const ctrl = this._activeTurns.get(threadId);
    ctrl?.onInteractionRequested?.(entry);
  }

  respondToInteraction(interactionId, { decision = 'accept', answers = null, text = '' } = {}) {
    const entry = this._pendingInteractions.get(interactionId);
    if (!entry) {
      return { ok: false, error: `Pending interaction not found or already resolved: ${interactionId}` };
    }
    this._pendingInteractions.delete(interactionId);

    let resultPayload;
    if (entry.method === 'item/tool/requestUserInput') {
      const normalizedAnswers = {};
      if (answers && typeof answers === 'object') {
        for (const [qId, val] of Object.entries(answers)) {
          if (val && Array.isArray(val.answers)) {
            normalizedAnswers[qId] = { answers: val.answers.map(String) };
          } else if (Array.isArray(val)) {
            normalizedAnswers[qId] = { answers: val.map(String) };
          } else {
            normalizedAnswers[qId] = { answers: [String(val ?? '')] };
          }
        }
      } else if (entry.questions.length > 0) {
        normalizedAnswers[entry.questions[0].id] = { answers: [String(text || decision || '')] };
      }
      resultPayload = { answers: normalizedAnswers };
    } else {
      const allowed = new Set(['accept', 'acceptForSession', 'decline', 'cancel']);
      const safeDecision = allowed.has(decision) ? decision : 'decline';
      resultPayload = { decision: safeDecision };
    }

    try {
      this._writeJson({ jsonrpc: '2.0', id: entry.rpcId, result: resultPayload });
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }

    this.emit('interaction:resolved', {
      interactionId,
      threadId: entry.threadId,
      turnId: entry.turnId,
      payload: resultPayload,
    });
    const ctrl = this._activeTurns.get(entry.threadId);
    ctrl?.onInteractionResolved?.(entry, resultPayload);
    return { ok: true, interactionId, threadId: entry.threadId, payload: resultPayload };
  }

  _handleNotification(method, params) {
    // Live rate-limit push -> refresh quota cache automatically
    if (method === 'account/rateLimits/updated' && params) {
      const normalized = normalizeRateLimitsPayload(params);
      this._quotaCache = { data: normalized, fetchedAt: Date.now() };
      this.emit('quota:updated', normalized);
    }

    if (method === 'serverRequest/resolved' && params?.requestId !== undefined) {
      for (const [k, entry] of this._pendingInteractions) {
        if (entry.rpcId === params.requestId) {
          this._pendingInteractions.delete(k);
          this.emit('interaction:resolved', { interactionId: k, threadId: entry.threadId, reason: 'server_resolved' });
        }
      }
    }

    this.emit('notification', { method, params });

    const threadId = String(params?.threadId || params?.thread?.id || '');
    if (threadId && this._activeTurns.has(threadId)) {
      this._activeTurns.get(threadId).onNotification(method, params);
    }
  }

  // --- High-level Official RPC Wrappers ---

  async readConfig(cwd = '') {
    return this.request('config/read', { ...(cwd ? { cwd } : {}), includeLayers: false }, { timeoutMs: 15_000 });
  }

  getCachedConfigSummary() {
    return this._configCache.data;
  }

  async readConfigSummary({ force = false } = {}) {
    const cache = this._configCache;
    if (cache.pending) return cache.pending;
    if (!force && cache.data && Date.now() - cache.fetchedAt < 60_000) return cache.data;
    cache.pending = this.readConfig()
      .then(({ config }) => {
        cache.data = {
          model: config?.model || '',
          modelProvider: config?.model_provider || '',
          reasoningEffort: config?.model_reasoning_effort || '',
        };
        cache.fetchedAt = Date.now();
        return cache.data;
      })
      .finally(() => { cache.pending = null; });
    return cache.pending;
  }

  async listModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._modelsCache.data && now - this._modelsCache.fetchedAt < 60_000) {
      return this._modelsCache.data;
    }
    const models = [];
    let cursor = null;
    for (let page = 0; page < 10; page += 1) {
      const res = await this.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}), includeHidden: false }, { timeoutMs: 15_000 });
      const items = Array.isArray(res?.data) ? res.data : [];
      for (const m of items) {
        models.push({
          id: m.id || m.model,
          model: m.model || m.id,
          displayName: m.displayName || m.model || m.id,
          description: m.description || '',
          isDefault: Boolean(m.isDefault),
          defaultReasoningEffort: m.defaultReasoningEffort || 'medium',
          supportedReasoningEfforts: Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts.map((e) => (typeof e === 'string' ? e : e.reasoningEffort || e.effort || String(e)))
            : ['low', 'medium', 'high', 'xhigh'],
          serviceTiers: Array.isArray(m.serviceTiers) ? m.serviceTiers : [],
          defaultServiceTier: m.defaultServiceTier || null,
        });
      }
      cursor = res?.nextCursor || null;
      if (!cursor) break;
    }
    const codexConfig = await this.readConfigSummary({ force }).catch(() => this.getCachedConfigSummary());
    const payload = {
      ok: true,
      fetchedAt: new Date().toISOString(),
      codexConfig,
      defaultModel: codexConfig?.model || models.find((m) => m.isDefault)?.model || models[0]?.model || '',
      defaultEffort: codexConfig?.reasoningEffort || models.find((m) => m.isDefault)?.defaultReasoningEffort || 'medium',
      models,
    };
    this._modelsCache = { data: payload, fetchedAt: now };
    return payload;
  }

  async readRateLimits({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._quotaCache.data && now - this._quotaCache.fetchedAt < 60_000) {
      return { ...this._quotaCache.data, cached: true };
    }
    const configPromise = this.readConfigSummary({ force }).catch(() => this.getCachedConfigSummary());
    let quota;
    try {
      quota = normalizeRateLimitsPayload(await this.request('account/rateLimits/read', {}, { timeoutMs: 12_000 }));
    } catch (err) {
      quota = { available: false, error: err?.message || String(err), oauthProtected: this._oauthProtected };
    }
    const codexConfig = await configPromise;
    const modelProvider = codexConfig?.modelProvider;
    const data = {
      ...quota,
      codexConfig,
      customProvider: (!quota.available || !quota.primary) && modelProvider && modelProvider.toLowerCase() !== 'openai' ? modelProvider : '',
      fetchedAt: new Date().toISOString(),
    };
    this._quotaCache = { data, fetchedAt: Date.now() };
    return { ...data, cached: false };
  }

  async startThread({ cwd, model = '', sandbox = 'workspace-write', approvalPolicy = 'never', serviceTier = '', ephemeral = true } = {}) {
    const resolvedModel = resolveModelAlias(model);
    const params = {
      cwd,
      sandbox: normalizeSandboxMode(sandbox),
      approvalPolicy,
      ephemeral: Boolean(ephemeral),
    };
    if (resolvedModel) params.model = resolvedModel;
    if (serviceTier === 'fast') params.serviceTier = 'fast';
    else if (serviceTier === 'standard') params.serviceTier = 'default';
    const res = await this.request('thread/start', params, { timeoutMs: 25_000 });
    return {
      ...(res?.thread || {}),
      id: res?.thread?.id || res?.id || '',
      model: res?.model || res?.thread?.model || '',
      modelProvider: res?.modelProvider || res?.thread?.modelProvider || '',
      reasoningEffort: res?.reasoningEffort || res?.thread?.reasoningEffort || '',
      serviceTier: res?.serviceTier || res?.thread?.serviceTier || '',
    };
  }

  async resumeThread({ threadId, cwd = '', model = '', sandbox = 'workspace-write', approvalPolicy = 'never', serviceTier = '' } = {}) {
    const resolvedModel = resolveModelAlias(model);
    const params = {
      threadId,
      sandbox: normalizeSandboxMode(sandbox),
      approvalPolicy,
    };
    if (cwd) params.cwd = cwd;
    if (resolvedModel) params.model = resolvedModel;
    if (serviceTier === 'fast') params.serviceTier = 'fast';
    else if (serviceTier === 'standard') params.serviceTier = 'default';
    const res = await this.request('thread/resume', params, { timeoutMs: 25_000 });
    return {
      ...(res?.thread || {}),
      id: res?.thread?.id || res?.id || threadId,
      model: res?.model || res?.thread?.model || '',
      modelProvider: res?.modelProvider || res?.thread?.modelProvider || '',
      reasoningEffort: res?.reasoningEffort || res?.thread?.reasoningEffort || '',
      serviceTier: res?.serviceTier || res?.thread?.serviceTier || '',
    };
  }

  async forkThread({ threadId, cwd = '' } = {}) {
    const res = await this.request('thread/fork', { threadId, ephemeral: false, ...(cwd ? { cwd } : {}) }, { timeoutMs: 25_000 });
    return res?.thread || res;
  }

  async compactThread(threadId, resumeOptions = null) {
    const compact = () => this.request('thread/compact/start', { threadId }, { timeoutMs: 25_000 });
    try {
      return await compact();
    } catch (err) {
      if (!resumeOptions || this._activeTurns.has(threadId) ||
        !/thread (?:not (?:loaded|found)|.+ not (?:loaded|found))|unknown thread|no thread found/i.test(err.message)) throw err;
      await this.resumeThread({ threadId, ...resumeOptions });
      return compact();
    }
  }

  async listThreads({ limit = 20 } = {}) {
    const res = await this.request('thread/list', { limit }, { timeoutMs: 15_000 });
    return Array.isArray(res?.data) ? res.data : [];
  }

  async steerTurn({ threadId, expectedTurnId, text }) {
    if (!threadId || !expectedTurnId) {
      throw new Error('steerTurn requires both threadId and expectedTurnId');
    }
    const safety = checkCommandSafety(text, {});
    if (!safety.safe) {
      throw new Error(`Safety guard blocked steer prompt: ${safety.reason}`);
    }
    return this.request(
      'turn/steer',
      {
        threadId,
        expectedTurnId,
        input: buildUserInputArray(text),
      },
      { timeoutMs: 20_000 },
    );
  }

  async interruptTurn({ threadId, turnId }) {
    if (!threadId || !turnId) {
      throw new Error('interruptTurn requires both threadId and turnId');
    }
    return this.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 15_000 });
  }

  /**
   * Executes a full streaming turn on `codex app-server --stdio` and returns a handle
   * allowing BOTH sync waiting (with 120s safe deadline) AND live background tracking.
   */
  async startManagedTurn({
    cwd,
    prompt,
    sandbox = 'workspace-write',
    approvalPolicy = 'never',
    model = '',
    effort = '',
    speed = 'inherit', // 'inherit' | 'fast' | 'standard'
    ephemeral = true,
    resumeThreadId = '',
    outputSchema = null,
    localImages = [],
    idleTimeoutMs = 600_000,
    onEvent = null,
    onInteraction = null,
  }) {
    const safety = checkCommandSafety(prompt, { cwd });
    if (!safety.safe) {
      throw new Error(`Safety guard blocked Codex task: ${safety.reason}`);
    }

    await this.ensureStarted();
    const resolvedModel = resolveModelAlias(model);
    const serviceTier = speed === 'fast' ? 'fast' : speed === 'standard' ? 'standard' : '';

    let thread;
    if (resumeThreadId) {
      thread = await this.resumeThread({
        threadId: resumeThreadId,
        cwd,
        model: resolvedModel,
        sandbox,
        approvalPolicy,
        serviceTier,
      });
    } else {
      thread = await this.startThread({
        cwd,
        model: resolvedModel,
        sandbox,
        approvalPolicy,
        serviceTier,
        ephemeral,
      });
    }

    const threadId = String(thread?.id || resumeThreadId);
    if (!threadId) {
      throw new Error('codex app-server did not return a thread id');
    }

    const requestedEffort = String(effort ?? '').trim();
    const explicitEffort = ['auto', 'inherit'].includes(requestedEffort) ? '' : requestedEffort;
    const needsConfig = !(thread.model || resolvedModel) || !(explicitEffort || thread.reasoningEffort) || !thread.modelProvider;
    const configPromise = needsConfig
      ? this.readConfigSummary().catch(() => this.getCachedConfigSummary())
      : Promise.resolve(null);

    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    let finished = false;
    let turnId = '';
    let finalAgentText = '';
    let latestDiff = '';
    let latestUsage = null;
    let compactions = 0;
    let idleTimer = null;
    const itemTexts = new Map();
    const messagePhases = new Map();

    const finish = (outcome) => {
      if (finished) return;
      finished = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (this._activeTurns.get(threadId) === ctrl) {
        this._activeTurns.delete(threadId);
      }
      // Clean up any dangling interactions for this thread
      for (const [k, entry] of this._pendingInteractions) {
        if (entry.threadId === threadId) {
          this._pendingInteractions.delete(k);
        }
      }
      resolveDone({
        ...outcome,
        threadId,
        turnId,
        output: outcome.output ?? finalAgentText,
        diff: latestDiff,
        tokenUsage: latestUsage,
        compactions,
      });
    };

    const bumpIdle = () => {
      if (finished || idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (finished) return;
        if (turnId) {
          this.interruptTurn({ threadId, turnId }).catch(() => {});
        }
        finish({
          ok: false,
          status: 'failed',
          error: `Codex turn timed out after ${Math.round(idleTimeoutMs / 1000)}s of inactivity.`,
        });
      }, idleTimeoutMs);
      if (idleTimer?.unref) idleTimer.unref();
    };

    const ctrl = {
      threadId,
      get turnId() {
        return turnId;
      },
      onInteractionRequested: (entry) => {
        // Pause idle timer while waiting for human input/approval
        if (idleTimer) clearTimeout(idleTimer);
        onInteraction?.('requested', entry);
      },
      onInteractionResolved: (entry, payload) => {
        bumpIdle();
        onInteraction?.('resolved', entry, payload);
      },
      onCrash: (err) => {
        finish({
          ok: false,
          status: 'failed',
          error: err?.message || 'codex app-server exited unexpectedly',
        });
      },
      onNotification: (method, params) => {
        bumpIdle();
        if (method === 'turn/started' && params?.turn?.id) {
          turnId = String(params.turn.id);
        } else if (method === 'item/started' && params?.item?.type === 'agentMessage') {
          messagePhases.set(String(params.item.id), params.item.phase);
        } else if (method === 'item/agentMessage/delta') {
          const itemId = String(params.itemId || 'msg');
          const prev = itemTexts.get(itemId) || '';
          const next = prev + String(params.delta || '');
          itemTexts.set(itemId, next);
          if (messagePhases.get(itemId) !== 'commentary') finalAgentText = next;
        } else if (method === 'item/completed' && params?.item?.type === 'agentMessage') {
          const phase = params.item.phase || messagePhases.get(String(params.item.id));
          if (phase !== 'commentary' && typeof params.item.text === 'string' && params.item.text.length > 0) {
            finalAgentText = params.item.text;
          }
        } else if (method === 'turn/diff/updated' && typeof params?.diff === 'string') {
          latestDiff = params.diff;
        } else if (method === 'thread/tokenUsage/updated' && params?.tokenUsage) {
          latestUsage = params.tokenUsage;
        } else if (method === 'thread/compacted') {
          compactions += 1;
        } else if (method === 'item/started' && params?.item?.type === 'contextCompaction') {
          compactions += 1;
        }

        try {
          onEvent?.(method, params);
        } catch {
          // isolate observer errors
        }

        if (method === 'turn/completed') {
          const tStatus = String(params?.turn?.status || 'completed').toLowerCase();
          const errMsg = params?.turn?.error?.message || params?.error?.message || '';
          if (tStatus === 'interrupted' || tStatus === 'cancelled') {
            finish({ ok: false, status: 'cancelled', error: errMsg || 'Turn cancelled.' });
          } else if (tStatus === 'failed' || tStatus === 'error') {
            finish({ ok: false, status: 'failed', error: errMsg || 'Codex turn failed.' });
          } else {
            finish({ ok: true, status: 'completed', output: finalAgentText });
          }
        } else if (method === 'error' && params?.willRetry === false) {
          finish({ ok: false, status: 'failed', error: params?.error?.message || params?.message || 'Codex error' });
        }
      },
    };

    this._activeTurns.set(threadId, ctrl);
    bumpIdle();

    const turnParams = {
      threadId,
      cwd,
      input: buildUserInputArray(prompt, { localImages }),
      sandboxPolicy: buildSandboxPolicy(sandbox, cwd),
      approvalPolicy,
    };
    if (resolvedModel) turnParams.model = resolvedModel;
    if (explicitEffort) turnParams.effort = explicitEffort;
    if (serviceTier === 'fast') turnParams.serviceTier = 'fast';
    else if (serviceTier === 'standard') turnParams.serviceTier = 'default';
    if (outputSchema && typeof outputSchema === 'object') turnParams.outputSchema = outputSchema;

    try {
      const started = await this.request('turn/start', turnParams, { timeoutMs: 30_000 });
      if (started?.turn?.id) {
        turnId = String(started.turn.id);
      }
    } catch (err) {
      finish({ ok: false, status: 'failed', error: err?.message || String(err) });
      throw err;
    }

    const config = await configPromise;
    return {
      threadId,
      resolvedModel: thread.model || resolvedModel || config?.model || '',
      resolvedEffort: explicitEffort || thread.reasoningEffort || config?.reasoningEffort || '',
      resolvedProvider: thread.modelProvider || config?.modelProvider || '',
      resolvedServiceTier: serviceTier || thread?.serviceTier || '',
      get turnId() {
        return turnId;
      },
      done: donePromise,
      steer: (text) => this.steerTurn({ threadId, expectedTurnId: turnId, text }),
      interrupt: () => (turnId ? this.interruptTurn({ threadId, turnId }) : Promise.resolve()),
    };
  }

  async restart() {
    this.close();
    await this.ensureStarted();
  }

  close() {
    this._closed = true;
    const proc = this._proc;
    this._proc = null;
    this._initialized = false;
    if (this._rl) {
      try {
        this._rl.close();
      } catch {}
      this._rl = null;
    }
    if (proc) {
      try {
        proc.stdin?.end();
      } catch {}
      try {
        proc.kill('SIGTERM');
      } catch {}
    }
  }
}
