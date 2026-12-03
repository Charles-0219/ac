import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import xtermHeadlessPkg from '@xterm/headless';
import serializePkg from '@xterm/addon-serialize';
import {
  buildAgentSpawnEnv,
  buildClaudeInlineHookSettings,
  findBinary,
  resolveModelAlias,
} from './env-auth.mjs';
import { getCurrentBranch, isGitRepo } from './git.mjs';
import {
  buildSkillHandoffSection,
  resolveSkills,
  stagePinnedSkills,
} from './skills.mjs';
import { loadWorkspaceConfig, writeHandoffFile } from './state.mjs';
import {
  readClaudeLastAssistantMessage,
  readCodexLastAssistantMessage,
} from './transcripts.mjs';

const HeadlessTerminal = xtermHeadlessPkg?.Terminal || xtermHeadlessPkg?.default?.Terminal || xtermHeadlessPkg;
const SerializeAddon = serializePkg?.SerializeAddon || serializePkg?.default?.SerializeAddon || serializePkg;

const MAX_CHUNK_HISTORY = 1200;
const HUMAN_TYPING_GRACE_MS = 15_000;
const INLINE_PASTE_MAX_CHARS = 600;

export class PtyManager extends EventEmitter {
  constructor({ ptyBridgePath, daemonPort = 0, daemonToken = '', dataDir = '' } = {}) {
    super();
    this.ptyBridgePath = ptyBridgePath ? path.resolve(ptyBridgePath) : '';
    this.daemonPort = daemonPort;
    this.daemonToken = daemonToken;
    this.dataDir = dataDir;
    this.panes = new Map();
    this.globalSeq = 0;
    this.pollWaiters = new Set();
    this.eventLog = [];
    this.maxEventLog = 300;
  }

  setDaemonEndpoint(port, token) {
    this.daemonPort = port;
    this.daemonToken = token;
  }

  _nextSeq() {
    this.globalSeq += 1;
    return this.globalSeq;
  }

  _recordEvent(event) {
    const entry = {
      seq: this._nextSeq(),
      ts: Date.now(),
      ...event,
    };
    this.eventLog.push(entry);
    if (this.eventLog.length > this.maxEventLog) {
      this.eventLog.splice(0, this.eventLog.length - this.maxEventLog);
    }
    this.emit('ac-event', entry);
    this._notifyPollWaiters();
    return entry;
  }

  _notifyPollWaiters() {
    for (const wake of this.pollWaiters) {
      try {
        wake();
      } catch {}
    }
  }

  _buildSpawnSpec({
    paneId,
    agent = 'shell',
    cwd,
    role = 'writer',
    model = '',
    effort = '',
    sandbox = '',
    permissionMode = 'acceptEdits',
    resumeSessionId = '',
    worktree = false,
    oauthProtected = true,
    customCmd = '',
    customArgs = [],
  }) {
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const sessionId = resumeSessionId || crypto.randomUUID();
    const hookToken = crypto.randomBytes(24).toString('hex');
    let cmd = customCmd;
    let args = [...(customArgs || [])];

    if (!cmd) {
      if (agent === 'claude') {
        cmd = findBinary('claude', 'AC_CLAUDE_BIN') || 'claude';
        args = [];
        if (resumeSessionId) {
          args.push('--resume', resumeSessionId);
        } else {
          args.push('--session-id', sessionId);
        }
        if (role === 'reviewer') {
          args.push('--permission-mode', 'plan');
        } else if (permissionMode) {
          args.push('--permission-mode', permissionMode);
        }
        if (model) args.push('--model', model);
        const inlineHooks = buildClaudeInlineHookSettings({
          daemonPort: this.daemonPort,
          hookToken,
          paneId,
          workspaceCwd: resolvedCwd,
        });
        if (inlineHooks) {
          args.push('--settings', inlineHooks);
        }
      } else if (agent === 'codex') {
        cmd = findBinary('codex', 'AC_CODEX_BIN') || 'codex';
        args = [];
        if (resumeSessionId) {
          args.push('resume', resumeSessionId);
        } else {
          const effSandbox = sandbox || (role === 'reviewer' ? 'read-only' : 'workspace-write');
          args.push('-C', resolvedCwd);
          if (role === 'writer' && effSandbox === 'workspace-write') {
            // `--approve-for-me` implies workspace-write and conflicts with `-s`/`--sandbox` in Codex CLI >=0.173
            args.push('--approve-for-me');
          } else {
            args.push('-s', effSandbox);
          }
          if (worktree) args.push('--worktree');
        }
        const resolvedModel = resolveModelAlias(model);
        if (resolvedModel) args.push('-m', resolvedModel);
        if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      } else {
        cmd = process.env.SHELL || '/bin/zsh';
        args = ['-l'];
      }
    }

    const { env, unsetEnv } = buildAgentSpawnEnv({
      agent,
      role,
      oauthProtected,
      paneId,
      daemonPort: this.daemonPort,
    });

    return { cmd, args, cwd: resolvedCwd, env, unsetEnv, sessionId, hookToken };
  }

  /**
   * Spawns a new persistent interactive PTY pane (`claude`, `codex`, or `shell`).
   */
  spawnPane(options = {}) {
    const paneId = options.paneId || `${options.agent || 'shell'}-${crypto.randomBytes(3).toString('hex')}`;
    if (this.panes.has(paneId)) {
      const existing = this.panes.get(paneId);
      if (existing.status !== 'exited') return this.getPaneSummary(paneId);
      this.panes.delete(paneId);
    }

    const cwd = path.resolve(options.cwd || process.cwd());
    const wsCfg = loadWorkspaceConfig(cwd, this.dataDir || undefined);
    const agent = options.agent || 'shell';
    const role = options.role || (agent === 'codex' && options.sandbox === 'read-only' ? 'reviewer' : 'writer');
    const oauthProtected = options.oauthProtected !== undefined ? Boolean(options.oauthProtected) : wsCfg.oauthProtected;
    const cols = Math.max(40, Math.min(300, Number(options.cols) || 120));
    const rows = Math.max(10, Math.min(120, Number(options.rows) || 34));

    // Shared-workspace single-writer soft lock warning
    let writeConflictWarning = null;
    if (role === 'writer' && (agent === 'claude' || agent === 'codex')) {
      for (const other of this.panes.values()) {
        if (
          other.status !== 'exited' &&
          other.role === 'writer' &&
          other.cwd === cwd &&
          (other.agent === 'claude' || other.agent === 'codex')
        ) {
          writeConflictWarning = `Shared workspace write lock warning: "${other.paneId}" (${other.agent}) is already writing in ${cwd}. Consider opening an isolated Git Worktree to avoid concurrent file overwrites.`;
          break;
        }
      }
    }

    const spec = this._buildSpawnSpec({
      paneId,
      agent,
      cwd,
      role,
      model: options.model || '',
      effort: options.effort || '',
      sandbox: options.sandbox || '',
      permissionMode: options.permissionMode || 'acceptEdits',
      resumeSessionId: options.resumeSessionId || '',
      worktree: Boolean(options.worktree),
      oauthProtected,
      customCmd: options.cmd || '',
      customArgs: options.args || [],
    });

    const term = new HeadlessTerminal({
      cols,
      rows,
      scrollback: 3000,
      allowProposedApi: true,
    });
    const serializeAddon = new SerializeAddon();
    term.loadAddon(serializeAddon);

    const pythonBin = findBinary('python3', 'AC_PYTHON_BIN') || '/usr/bin/python3';
    const bridgeCfg = JSON.stringify({
      cmd: spec.cmd,
      args: spec.args,
      cwd: spec.cwd,
      cols,
      rows,
      env: spec.env,
      unsetEnv: spec.unsetEnv,
    });

    const proc = spawn(pythonBin, [this.ptyBridgePath, bridgeCfg], {
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    });

    const branch = isGitRepo(spec.cwd) ? getCurrentBranch(spec.cwd) : '';
    const pane = {
      paneId,
      title: options.title || (agent === 'claude' ? 'Claude Code TUI' : agent === 'codex' ? 'Codex TUI' : 'Shell'),
      agent,
      role,
      sandbox: options.sandbox || (agent === 'codex' ? (role === 'reviewer' ? 'read-only' : 'workspace-write') : role === 'reviewer' ? 'read-only' : 'workspace-write'),
      cwd: spec.cwd,
      branch,
      isWorktree: Boolean(options.isWorktree || spec.cwd.includes(`${path.sep}.worktrees${path.sep}`)),
      oauthProtected,
      sessionId: spec.sessionId,
      hookToken: spec.hookToken,
      transcriptPath: '',
      lastAssistantMessage: '',
      status: 'starting',
      statusReason: '',
      attentionMessage: '',
      humanOwned: false,
      lastHumanInputAt: 0,
      lastOutputAt: Date.now(),
      createdAt: Date.now(),
      pid: null,
      exitCode: null,
      cols,
      rows,
      hidden: false,
      writeConflictWarning,
      term,
      serializeAddon,
      proc,
      chunks: [],
      droppedBeforeSeq: 0,
      appliedSeq: this.globalSeq,
      pendingQueue: [],
      outLineBuf: '',
      lastNotifyTitle: '',
      idleTimer: null,
      turnActive: false,
      turnHadOutput: false,
      turnStartedAt: 0,
    };

    this.panes.set(paneId, pane);
    this._wireBridgeProcess(pane);
    this._recordEvent({ type: 'pane_spawned', paneId, agent, role, cwd: spec.cwd });

    return this.getPaneSummary(paneId);
  }

  _wireBridgeProcess(pane) {
    const sendControl = (obj) => {
      if (!pane.proc || pane.proc.killed || !pane.proc.stdin.writable) return false;
      try {
        pane.proc.stdin.write(`${JSON.stringify(obj)}\n`);
        return true;
      } catch {
        return false;
      }
    };
    pane.sendControl = sendControl;

    pane.proc.stdout.on('data', (chunk) => {
      pane.outLineBuf += chunk.toString('utf8');
      let idx;
      while ((idx = pane.outLineBuf.indexOf('\n')) !== -1) {
        const line = pane.outLineBuf.slice(0, idx).trim();
        pane.outLineBuf = pane.outLineBuf.slice(idx + 1);
        if (!line) continue;
        this._handleBridgeMessage(pane, line);
      }
    });

    pane.proc.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        this._recordEvent({ type: 'pane_stderr', paneId: pane.paneId, message: msg.slice(0, 500) });
      }
    });

    pane.proc.on('close', (code) => {
      if (pane.status !== 'exited') {
        pane.status = 'exited';
        pane.exitCode = pane.exitCode ?? code ?? 0;
        this._recordEvent({ type: 'pane_exited', paneId: pane.paneId, exitCode: pane.exitCode });
      }
      if (pane.idleTimer) {
        clearTimeout(pane.idleTimer);
        pane.idleTimer = null;
      }
    });
  }

  _handleBridgeMessage(pane, line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.t === 'ready') {
      pane.pid = msg.pid;
      pane.status = 'idle';
      this._recordEvent({ type: 'pane_ready', paneId: pane.paneId, pid: msg.pid });
      return;
    }

    if (msg.t === 'err') {
      pane.status = 'error';
      pane.statusReason = msg.message || 'PTY bridge error';
      this._recordEvent({ type: 'pane_error', paneId: pane.paneId, message: pane.statusReason });
      return;
    }

    if (msg.t === 'x') {
      pane.status = 'exited';
      pane.exitCode = msg.code ?? 0;
      // Cleanly reset bracketed paste & mouse tracking so reattached frontends never leak garbage
      const cleanup = Buffer.from('\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?1049l', 'utf8');
      this._pushOutputChunk(pane, cleanup.toString('base64'), cleanup);
      this._recordEvent({ type: 'pane_exited', paneId: pane.paneId, exitCode: pane.exitCode, signal: msg.signal });
      return;
    }

    if (msg.t === 'o' && typeof msg.d === 'string') {
      const rawBuf = Buffer.from(msg.d, 'base64');
      pane.lastOutputAt = Date.now();

      // Answer basic headless startup capability queries if terminal hasn't been answered yet
      const rawStr = rawBuf.toString('latin1');
      if (rawStr.includes('\x1b[6n')) {
        // Cursor position report fallback (row 1, col 1)
        const row = (pane.term.buffer?.active?.cursorY ?? 0) + 1;
        const col = (pane.term.buffer?.active?.cursorX ?? 0) + 1;
        pane.sendControl({ t: 'i', d: Buffer.from(`\x1b[${row};${col}R`, 'ascii').toString('base64') });
      }
      if (rawStr.includes('\x1b[c') || rawStr.includes('\x1b[0c')) {
        pane.sendControl({ t: 'i', d: Buffer.from('\x1b[?62;22c', 'ascii').toString('base64') });
      }

      // Sniff OSC 9 / 99 / 777 notifications & BEL
      this._sniffTerminalSignals(pane, rawBuf.toString('utf8'));

      // Allocate seq BEFORE queuing async term.write so appliedSeq accurately marks
      // the exact last sequence committed inside the headless VT mirror!
      const seq = this._pushOutputChunk(pane, msg.d, rawBuf);
      pane.term.write(rawBuf, () => {
        if (seq > pane.appliedSeq) pane.appliedSeq = seq;
      });

      // Update working state (unless waiting_approval was explicitly set by Hook)
      if (pane.status === 'starting' || pane.status === 'idle' || pane.status === 'done') {
        pane.status = 'working';
      }
      if (pane.turnActive && Date.now() - pane.turnStartedAt >= 200) {
        pane.turnHadOutput = true;
      }
      if (pane.idleTimer) clearTimeout(pane.idleTimer);
      pane.idleTimer = setTimeout(() => {
        if (pane.status === 'working' && Date.now() - pane.lastOutputAt >= 2800) {
          if (pane.turnActive && pane.turnHadOutput && pane.agent !== 'claude') {
            if (this._isNonHookPaneTurnFinished(pane)) {
              pane.turnActive = false;
              pane.turnHadOutput = false;
              pane.status = 'done';
              pane.attentionMessage = '';
              this._recordEvent({
                type: 'turn_done',
                paneId: pane.paneId,
                agent: pane.agent,
                sessionId: pane.sessionId,
                source: 'vt_idle',
              });
              this._drainPendingQueue(pane);
            }
            // If still thinking/running silently, stay 'working' so stall_watchdog remains armed
            return;
          }
          pane.status = 'idle';
          this._recordEvent({ type: 'pane_idle', paneId: pane.paneId });
          this._drainPendingQueue(pane);
        }
      }, 3200);
      if (pane.idleTimer?.unref) pane.idleTimer.unref();
    }
  }

  _isNonHookPaneTurnFinished(pane) {
    if (pane.agent === 'shell') return true;
    if (pane.agent === 'codex') {
      const { screenText } = this.readCleanScreen(pane.paneId, { maxLines: 14 });
      if (/esc to interrupt|working\s*\(/i.test(screenText)) return false;
      return /(?:^|\n)\s*›(?:\s|$)/m.test(screenText);
    }
    return true;
  }

  _sniffTerminalSignals(pane, utf8Chunk) {
    // OSC 9;msg BEL/ST or OSC 777;notify;title;body BEL/ST
    const osc9 = utf8Chunk.match(/\x1b\]9;([^\x07\x1b]+)(?:\x07|\x1b\\)/);
    const osc777 = utf8Chunk.match(/\x1b\]777;notify;([^;]*);([^\x07\x1b]+)(?:\x07|\x1b\\)/);
    if (osc9 || osc777) {
      const body = osc777 ? `${osc777[1]}: ${osc777[2]}` : osc9[1];
      pane.attentionMessage = body.trim();
      if (/approv|confirm|permission|allow|input/i.test(body)) {
        pane.status = 'waiting_approval';
        this._recordEvent({ type: 'waiting_approval', paneId: pane.paneId, message: pane.attentionMessage, source: 'osc' });
      } else {
        this._recordEvent({ type: 'notification', paneId: pane.paneId, message: pane.attentionMessage, source: 'osc' });
      }
    }
  }

  _pushOutputChunk(pane, dataB64, rawBuf) {
    const seq = this._nextSeq();
    pane.chunks.push({ seq, dataB64, ts: Date.now(), bytes: rawBuf.length });
    if (pane.chunks.length > MAX_CHUNK_HISTORY) {
      const removed = pane.chunks.splice(0, pane.chunks.length - MAX_CHUNK_HISTORY);
      const lastDropped = removed[removed.length - 1];
      if (lastDropped && lastDropped.seq > pane.droppedBeforeSeq) {
        pane.droppedBeforeSeq = lastDropped.seq;
      }
    }
    this.emit('pty-data', { paneId: pane.paneId, seq, dataB64 });
    this._notifyPollWaiters();
    return seq;
  }

  verifyPaneHookToken(paneId, token) {
    const pane = this.panes.get(paneId);
    if (!pane || !pane.hookToken || !token) return false;
    const a = Buffer.from(String(pane.hookToken), 'utf8');
    const b = Buffer.from(String(token), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  /**
   * Ingests structured non-invasive Hook callbacks from Claude Code or Codex.
   */
  handleHookEvent({ paneId, agent = 'claude', eventName, payload = {} }) {
    const pane = this.panes.get(paneId);
    if (!pane) return { ok: false, reason: 'pane not found' };
    const safePayload = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};

    if (safePayload.session_id) pane.sessionId = String(safePayload.session_id);
    if (safePayload.transcript_path) pane.transcriptPath = String(safePayload.transcript_path);
    if (safePayload.last_assistant_message) {
      pane.lastAssistantMessage = String(safePayload.last_assistant_message);
    }

    const ev = String(eventName || safePayload.hook_event_name || '').trim();
    if (ev === 'SessionStart') {
      pane.status = 'idle';
      this._recordEvent({ type: 'session_start', paneId, agent, sessionId: pane.sessionId });
    } else if (ev === 'PermissionRequest') {
      pane.status = 'waiting_approval';
      pane.attentionMessage = safePayload.tool_name
        ? `Permission requested for ${safePayload.tool_name}`
        : safePayload.message || 'Agent is waiting for user approval';
      this._recordEvent({
        type: 'waiting_approval',
        paneId,
        agent,
        message: pane.attentionMessage,
        toolName: safePayload.tool_name || '',
        source: 'hook',
      });
    } else if (ev === 'Notification') {
      const msg = safePayload.message || safePayload.notification_type || 'Notification';
      pane.attentionMessage = String(msg);
      if (safePayload.notification_type === 'permission_prompt' || /permission|approv/i.test(msg)) {
        pane.status = 'waiting_approval';
        this._recordEvent({ type: 'waiting_approval', paneId, agent, message: pane.attentionMessage, source: 'hook' });
      } else if (safePayload.notification_type === 'idle_prompt') {
        pane.status = 'idle';
        this._recordEvent({ type: 'pane_idle', paneId, agent, source: 'hook' });
        this._drainPendingQueue(pane);
      } else {
        this._recordEvent({ type: 'notification', paneId, agent, message: pane.attentionMessage, source: 'hook' });
      }
    } else if (ev === 'Stop') {
      pane.turnActive = false;
      pane.turnHadOutput = false;
      pane.status = 'done';
      pane.attentionMessage = '';
      if (!pane.lastAssistantMessage && pane.transcriptPath) {
        pane.lastAssistantMessage =
          agent === 'claude'
            ? readClaudeLastAssistantMessage(pane.transcriptPath) || ''
            : readCodexLastAssistantMessage(pane.transcriptPath) || '';
      }
      this._recordEvent({
        type: 'turn_done',
        paneId,
        agent,
        sessionId: pane.sessionId,
        lastAssistantMessage: pane.lastAssistantMessage.slice(0, 4000),
        source: 'hook',
      });
      this._drainPendingQueue(pane);
    }

    return { ok: true, pane: this.getPaneSummary(paneId) };
  }

  writeRawInput(paneId, data, { isHuman = false, isBase64 = false } = {}) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.status === 'exited') return false;
    const dataB64 = isBase64 ? String(data) : Buffer.from(String(data), 'utf8').toString('base64');
    if (isHuman) {
      pane.lastHumanInputAt = Date.now();
      // If user responds to an approval prompt, clear waiting state
      if (pane.status === 'waiting_approval') {
        pane.status = 'working';
        pane.attentionMessage = '';
      }
    }
    return pane.sendControl({ t: 'i', d: dataB64 });
  }

  setHumanTakeover(paneId, enabled) {
    const pane = this.panes.get(paneId);
    if (!pane) return null;
    pane.humanOwned = Boolean(enabled);
    if (pane.humanOwned) {
      pane.lastHumanInputAt = Date.now();
    }
    this._recordEvent({
      type: pane.humanOwned ? 'human_takeover' : 'human_released',
      paneId,
    });
    if (!pane.humanOwned) {
      this._drainPendingQueue(pane);
    }
    return this.getPaneSummary(paneId);
  }

  /**
   * Human-draft-safe programmatic prompt injection into a live TUI.
   * Uses file-pointer handoff for large payloads and Bracketed Paste (\x1b[200~...\x1b[201~).
   * Optionally resolves and stages pinned Skill snapshots inside the pane's workspace.
   */
  injectPrompt(
    paneId,
    promptText,
    { stageOnly = false, submit = true, force = false, handoffPrefix = 'handoff', skills = [], skillOptions = {} } = {},
  ) {
    const pane = this.panes.get(paneId);
    if (!pane) throw new Error(`Pane not found: ${paneId}`);
    if (pane.status === 'exited') throw new Error(`Pane has exited: ${paneId}`);

    let pinnedSkills = [];
    let payload = String(promptText || '');
    if (Array.isArray(skills) && skills.length > 0) {
      const resolved = resolveSkills(pane.cwd, skills, skillOptions);
      pinnedSkills = stagePinnedSkills(pane.cwd, resolved);
      const skillBlock = buildSkillHandoffSection(pinnedSkills);
      if (skillBlock) {
        payload = `${skillBlock}\n\n## Task Instructions\n${payload}`;
      }
    }

    let handoffFile = null;

    if (pinnedSkills.length > 0 || payload.length > INLINE_PASTE_MAX_CHARS || payload.includes('\n\n')) {
      handoffFile = writeHandoffFile(pane.cwd, handoffPrefix, payload);
      payload = `Read and execute the instructions in ${handoffFile}`;
    }

    const humanRecentlyTyped = Date.now() - pane.lastHumanInputAt < HUMAN_TYPING_GRACE_MS;
    if (!force && (pane.humanOwned || humanRecentlyTyped || pane.status === 'waiting_approval')) {
      pane.pendingQueue.push({ payload, stageOnly, submit, handoffFile, pinnedSkills, queuedAt: Date.now() });
      return {
        queued: true,
        reason: pane.humanOwned
          ? 'Pane is under manual human takeover'
          : pane.status === 'waiting_approval'
            ? 'Pane is waiting for user approval'
            : 'User typed recently (human-draft-safe lock)',
        handoffFile,
        pinnedSkills,
        queueLength: pane.pendingQueue.length,
      };
    }

    this._deliverBracketedPaste(pane, payload, { stageOnly, submit });
    return { queued: false, delivered: true, stageOnly, handoffFile, pinnedSkills };
  }

  _deliverBracketedPaste(pane, text, { stageOnly = false, submit = true } = {}) {
    const bracketed = `\x1b[200~${text}\x1b[201~`;
    pane.sendControl({ t: 'i', d: Buffer.from(bracketed, 'utf8').toString('base64') });
    if (!stageOnly && submit) {
      pane.status = 'working';
      pane.turnActive = true;
      pane.turnHadOutput = false;
      pane.turnStartedAt = Date.now();
      setTimeout(() => {
        if (pane.status !== 'exited') {
          pane.sendControl({ t: 'i', d: Buffer.from('\r', 'ascii').toString('base64') });
        }
      }, 90).unref();
    }
    this._recordEvent({ type: 'prompt_injected', paneId: pane.paneId, stageOnly, chars: text.length });
  }

  _drainPendingQueue(pane) {
    if (!pane || pane.pendingQueue.length === 0) return;
    if (pane.humanOwned || pane.status === 'waiting_approval' || pane.status === 'exited') return;
    if (Date.now() - pane.lastHumanInputAt < HUMAN_TYPING_GRACE_MS) return;
    const next = pane.pendingQueue.shift();
    if (next) {
      this._deliverBracketedPaste(pane, next.payload, { stageOnly: next.stageOnly, submit: next.submit });
    }
  }

  resizePane(paneId, cols, rows) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.status === 'exited') return false;
    const c = Math.max(20, Math.min(300, Math.floor(Number(cols) || 0)));
    const r = Math.max(5, Math.min(120, Math.floor(Number(rows) || 0)));
    if (c === pane.cols && r === pane.rows) return true;
    pane.cols = c;
    pane.rows = r;
    try {
      pane.term.resize(c, r);
    } catch {}
    return pane.sendControl({ t: 'r', cols: c, rows: r });
  }

  signalPane(paneId, sig = 'SIGINT') {
    const pane = this.panes.get(paneId);
    if (!pane || pane.status === 'exited') return false;
    return pane.sendControl({ t: 's', sig });
  }

  closePane(paneId, { keepHidden = false } = {}) {
    const pane = this.panes.get(paneId);
    if (!pane) return { ok: false, reason: 'not found' };
    if (keepHidden) {
      pane.hidden = true;
      this._recordEvent({ type: 'pane_hidden', paneId });
      return { ok: true, hidden: true };
    }
    if (pane.idleTimer) clearTimeout(pane.idleTimer);
    if (pane.status !== 'exited') {
      pane.sendControl({ t: 'k' });
    }
    try {
      pane.term.dispose();
    } catch {}
    this.panes.delete(paneId);
    this._recordEvent({ type: 'pane_closed', paneId });
    return { ok: true, closed: true };
  }

  /**
   * Serializes exact VT state + scrollback from @xterm/headless labeled with
   * `pane.appliedSeq` (the exact last chunk committed inside `term.write` callback),
   * so queued writes with `seq > appliedSeq` are never falsely acknowledged or skipped.
   */
  getSerializedSnapshot(paneId) {
    const pane = this.panes.get(paneId);
    if (!pane) return null;
    let serialized = '';
    try {
      serialized = pane.serializeAddon.serialize({ scrollback: 1000 });
    } catch {
      serialized = '';
    }
    return {
      paneId,
      cols: pane.cols,
      rows: pane.rows,
      seq: pane.appliedSeq,
      serializedB64: Buffer.from(serialized, 'utf8').toString('base64'),
    };
  }

  /**
   * Reads clean, ANSI-free text lines from the real VT emulator screen buffer
   * (plus latest structured JSONL assistant output when available).
   */
  readCleanScreen(paneId, { maxLines = 80 } = {}) {
    const pane = this.panes.get(paneId);
    if (!pane) return null;
    const buffer = pane.term.buffer?.active;
    const lines = [];
    if (buffer) {
      const total = buffer.length;
      const scanStart = Math.max(0, total - Math.max(maxLines, pane.rows) - 200);
      for (let i = scanStart; i < total; i += 1) {
        const line = buffer.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const trimmed = lines.slice(-maxLines);
    return {
      paneId,
      agent: pane.agent,
      status: pane.status,
      sessionId: pane.sessionId,
      humanOwned: pane.humanOwned,
      lastAssistantMessage: pane.lastAssistantMessage || '',
      screenText: trimmed.join('\n'),
    };
  }

  getPaneSummary(paneId) {
    const pane = this.panes.get(paneId);
    if (!pane) return null;
    return {
      paneId: pane.paneId,
      title: pane.title,
      agent: pane.agent,
      role: pane.role,
      sandbox: pane.sandbox,
      cwd: pane.cwd,
      branch: pane.branch,
      isWorktree: pane.isWorktree,
      oauthProtected: pane.oauthProtected,
      sessionId: pane.sessionId,
      status: pane.status,
      statusReason: pane.statusReason,
      attentionMessage: pane.attentionMessage,
      humanOwned: pane.humanOwned,
      hidden: pane.hidden,
      pid: pane.pid,
      exitCode: pane.exitCode,
      cols: pane.cols,
      rows: pane.rows,
      pendingQueueLength: pane.pendingQueue.length,
      writeConflictWarning: pane.writeConflictWarning,
      createdAt: pane.createdAt,
      lastOutputAt: pane.lastOutputAt,
    };
  }

  listPanes() {
    return Array.from(this.panes.keys()).map((id) => this.getPaneSummary(id));
  }

  /**
   * Computes exact missed chunks or full serialized resync snapshots using per-pane
   * cursors (`paneCursors[paneId]`, falling back to `sinceSeq`) plus an independent
   * `eventSeq` cursor, so an idle pane NEVER causes duplicate replay on a busy pane!
   */
  getReplaySince(sinceSeq = 0, paneIds = null, { paneCursors = null, eventSeq = null } = {}) {
    const targetIds = Array.isArray(paneIds) && paneIds.length > 0 ? paneIds : Array.from(this.panes.keys());
    const chunksByPane = {};
    const resyncSnapshots = {};
    const nextPaneCursors = {};
    const effectiveEventSince = Number.isFinite(Number(eventSeq)) && eventSeq !== null ? Number(eventSeq) : Number(sinceSeq) || 0;
    let nextEventSeq = effectiveEventSince;
    let maxSeen = Number(sinceSeq) || 0;
    let hasData = false;

    for (const id of targetIds) {
      const pane = this.panes.get(id);
      if (!pane) continue;
      const paneSince =
        paneCursors && Object.prototype.hasOwnProperty.call(paneCursors, id) && Number.isFinite(Number(paneCursors[id]))
          ? Number(paneCursors[id])
          : Number(sinceSeq) || 0;
      let paneMax = paneSince;

      // History overflow: force authoritative serialized snapshot resync AND replay
      // any queued chunks strictly newer than `snap.seq` (appliedSeq)
      if (paneSince > 0 && pane.droppedBeforeSeq > paneSince) {
        hasData = true;
        const snap = this.getSerializedSnapshot(id);
        if (snap) {
          resyncSnapshots[id] = snap;
          if (snap.seq > paneMax) paneMax = snap.seq;
          const tail = pane.chunks.filter((c) => c.seq > snap.seq);
          if (tail.length > 0) {
            const merged = Buffer.concat(tail.map((c) => Buffer.from(c.dataB64, 'base64')));
            chunksByPane[id] = merged.toString('base64');
            const lastTailSeq = tail[tail.length - 1].seq;
            if (lastTailSeq > paneMax) paneMax = lastTailSeq;
          }
        }
        nextPaneCursors[id] = paneMax;
        if (paneMax > maxSeen) maxSeen = paneMax;
        continue;
      }

      const fresh = pane.chunks.filter((c) => c.seq > paneSince);
      if (fresh.length > 0) {
        hasData = true;
        const merged = Buffer.concat(fresh.map((c) => Buffer.from(c.dataB64, 'base64')));
        chunksByPane[id] = merged.toString('base64');
        const lastSeq = fresh[fresh.length - 1].seq;
        if (lastSeq > paneMax) paneMax = lastSeq;
      }
      nextPaneCursors[id] = paneMax;
      if (paneMax > maxSeen) maxSeen = paneMax;
    }

    const events = this.eventLog.filter((e) => e.seq > effectiveEventSince);
    if (events.length > 0) {
      hasData = true;
      const lastEvSeq = events[events.length - 1].seq;
      if (lastEvSeq > nextEventSeq) nextEventSeq = lastEvSeq;
      if (lastEvSeq > maxSeen) maxSeen = lastEvSeq;
    }

    return { hasData, nextSeq: maxSeen, nextPaneCursors, nextEventSeq, chunksByPane, resyncSnapshots, events };
  }

  /**
   * Multiplexed long-poll for HTTP Long-Poll (Sidecar plugin://) AND MCP App fallback
   * (stays strictly at 1 in-flight poll across ALL panes!).
   */
  async pollUpdates({ sinceSeq = 0, paneCursors = null, eventSeq = null, paneIds = null, maxWaitMs = 3000 } = {}) {
    const collect = () => this.getReplaySince(sinceSeq, paneIds, { paneCursors, eventSeq });

    const immediate = collect();
    if (immediate.hasData || maxWaitMs <= 0) {
      return {
        seq: immediate.nextSeq,
        paneCursors: immediate.nextPaneCursors,
        eventSeq: immediate.nextEventSeq,
        chunksByPane: immediate.chunksByPane,
        resyncSnapshots: immediate.resyncSnapshots,
        events: immediate.events,
        panes: this.listPanes(),
      };
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.pollWaiters.delete(onWake);
        clearTimeout(timer);
        setTimeout(() => {
          const res = collect();
          resolve({
            seq: res.nextSeq,
            paneCursors: res.nextPaneCursors,
            eventSeq: res.nextEventSeq,
            chunksByPane: res.chunksByPane,
            resyncSnapshots: res.resyncSnapshots,
            events: res.events,
            panes: this.listPanes(),
          });
        }, 8);
      };

      const onWake = () => finish();
      const timer = setTimeout(finish, Math.min(10_000, Math.max(50, maxWaitMs)));
      if (timer?.unref) timer.unref();
      this.pollWaiters.add(onWake);
    });
  }

  /**
   * Zero-polling reactive wait for AGY orchestrator.
   * Wakes immediately on turn completion, waiting_approval, error, exit, human_takeover,
   * or when a tracked pane stalls for > stallThresholdMs.
   */
  async waitForEvent({ paneIds = [], timeoutMs = 120_000, stallThresholdMs = 25_000 } = {}) {
    const tracked = new Set(paneIds.length > 0 ? paneIds : Array.from(this.panes.keys()));
    if (tracked.size === 0) {
      return { reason: 'no_panes', panes: [] };
    }

    // Immediate terminal/attention check
    for (const id of tracked) {
      const p = this.panes.get(id);
      if (!p) continue;
      if (p.status === 'waiting_approval' || p.status === 'done' || p.status === 'error' || p.status === 'exited' || p.humanOwned) {
        return {
          reason: p.humanOwned ? 'human_takeover' : p.status,
          paneId: id,
          pane: this.getPaneSummary(id),
          screen: this.readCleanScreen(id, { maxLines: 50 }),
        };
      }
    }

    return new Promise((resolve) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        this.off('ac-event', onEvent);
        clearTimeout(timeoutTimer);
        clearInterval(stallTimer);
      };

      const onEvent = (ev) => {
        if (!ev.paneId || !tracked.has(ev.paneId)) return;
        if (
          ev.type === 'turn_done' ||
          ev.type === 'waiting_approval' ||
          ev.type === 'pane_error' ||
          ev.type === 'pane_exited' ||
          ev.type === 'human_takeover'
        ) {
          cleanup();
          resolve({
            reason: ev.type,
            paneId: ev.paneId,
            event: ev,
            pane: this.getPaneSummary(ev.paneId),
            screen: this.readCleanScreen(ev.paneId, { maxLines: 50 }),
          });
        }
      };

      const stallTimer = setInterval(() => {
        const now = Date.now();
        for (const id of tracked) {
          const p = this.panes.get(id);
          if (!p) continue;
          if (p.status === 'working' && now - p.lastOutputAt >= stallThresholdMs) {
            cleanup();
            resolve({
              reason: 'stall_watchdog',
              paneId: id,
              stalledMs: now - p.lastOutputAt,
              pane: this.getPaneSummary(id),
              screen: this.readCleanScreen(id, { maxLines: 50 }),
            });
            return;
          }
        }
      }, 2000);
      if (stallTimer?.unref) stallTimer.unref();

      const timeoutTimer = setTimeout(() => {
        cleanup();
        resolve({
          reason: 'timeout',
          panes: Array.from(tracked).map((id) => this.getPaneSummary(id)).filter(Boolean),
        });
      }, Math.min(600_000, Math.max(1000, timeoutMs)));
      if (timeoutTimer?.unref) timeoutTimer.unref();

      this.on('ac-event', onEvent);
    });
  }

  shutdownAll() {
    for (const id of Array.from(this.panes.keys())) {
      this.closePane(id);
    }
  }
}
