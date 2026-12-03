import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function decodeBase64Bytes(b64) {
  const bin = atob(b64 || '');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export { encodeBase64Utf8, decodeBase64Bytes };

/**
 * Unified Dual-Surface Transport:
 * - Sidecar Aux Pane (`plugin://`): same-origin HTTP + HTTP Long-Poll binary stream (~1-3ms, zero CSP risk)
 * - Global / Aux MCP App (`ui://`): `@modelcontextprotocol/ext-apps` + WebSocket to 127.0.0.1
 *   with automatic fallback to multiplexed `app.callServerTool()` (strictly <= 3 concurrent calls < 4 cap).
 */
export class AcTransport {
  constructor({ onData, onSnapshot, onPanes, onEvent, onStatus, onWorkspaceChange }) {
    this.onData = onData;
    this.onSnapshot = onSnapshot;
    this.onPanes = onPanes;
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.onWorkspaceChange = onWorkspaceChange;

    this.boot = window.__AC_BOOT__ || { mode: 'mcp-app' };
    this.mode = this.boot.mode === 'sidecar' ? 'sidecar' : 'mcp-app';
    this.mcpApp = null;
    this.hostCapabilities = {};
    this.ws = null;
    this.wsConnected = false;
    this.wsUrl = '';
    this.wsReadOnly = true;
    this.seq = 0;
    this.eventSeq = 0;
    this.paneCursors = {};
    this.destroyed = false;
    this.pollingActive = false;

    // Coalesced write queue (keeps MCP App callServerTool fallback strictly <= 1 writer in-flight!)
    this.writeBuffers = new Map();
    this.writeInFlight = false;
    this.writeFlushTimer = null;
  }

  _sidecarUrl(pathname) {
    const token = this.boot.sidecarToken || '';
    if (!token) return pathname;
    const sep = pathname.includes('?') ? '&' : '?';
    return `${pathname}${sep}token=${encodeURIComponent(token)}`;
  }

  async _sidecarFetchJson(pathname, { method = 'GET', body = null } = {}) {
    const headers = {};
    if (this.boot.sidecarToken) headers['X-Sidecar-Token'] = this.boot.sidecarToken;
    if (body !== null) headers['Content-Type'] = 'application/json';

    const fetchFn = window.sidecar && typeof window.sidecar.fetch === 'function'
      ? (url, init) => window.sidecar.fetch(url, init)
      : (url, init) => fetch(url, init);

    const res = await fetchFn(this._sidecarUrl(pathname), {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  async _callMcpTool(name, args = {}) {
    if (!this.mcpApp) throw new Error('MCP App not connected');
    const result = await this.mcpApp.callServerTool({ name, arguments: args });
    const txt = result?.content?.find((c) => c.type === 'text')?.text || '';
    if (result?.isError) {
      throw new Error(result?.structuredContent?.error || txt || `Tool ${name} failed`);
    }
    if (result?.structuredContent) return result.structuredContent;
    try {
      return JSON.parse(txt || '{}');
    } catch {
      return { raw: txt };
    }
  }

  async connect() {
    if (this.mode === 'sidecar') {
      let cwd = this.boot.defaultCwd || '';
      try {
        if (window.sidecar && typeof window.sidecar.getWorkspaceUris === 'function') {
          const uris = await window.sidecar.getWorkspaceUris();
          if (Array.isArray(uris) && uris.length > 0) {
            cwd = decodeURIComponent(String(uris[0]).replace(/^file:\/\//, ''));
          }
        }
      } catch {
        // fallback to defaultCwd
      }

      const data = await this._sidecarFetchJson(`/api/bootstrap?cwd=${encodeURIComponent(cwd)}`);
      this.seq = data.seq || 0;
      this.eventSeq = data.eventSeq ?? this.seq;
      this.paneCursors = { ...(data.paneCursors || {}) };
      this.onStatus?.('sidecar-http');
      this._startLongPollLoop('sidecar');
      return { ...data, surface: 'aux_pane', canMessageAgy: Boolean(window.sidecar?.agent?.sendMessage) };
    }

    // MCP App mode (Global Full-Page Sidebar OR Aux Pane MCP App)
    this.mcpApp = new App({ name: 'AC', version: '0.2.0' }, {});
    this.mcpApp.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };
    this.mcpApp.ontoolinput = ({ arguments: args } = {}) => {
      if (typeof args?.cwd === 'string' && args.cwd.trim()) {
        this.onWorkspaceChange?.(args.cwd.trim());
      }
    };
    this.mcpApp.ontoolresult = (result) => {
      const nextCwd = result?.structuredContent?.cwd;
      if (typeof nextCwd === 'string' && nextCwd.trim()) {
        this.onWorkspaceChange?.(nextCwd.trim());
      }
    };

    await this.mcpApp.connect();
    const ctx = this.mcpApp.getHostContext?.();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    this.hostCapabilities = this.mcpApp.getHostCapabilities?.() || {};

    const data = await this._callMcpTool('ac_pty_bootstrap', {});
    this.seq = data.seq || 0;
    this.eventSeq = data.eventSeq ?? this.seq;
    this.paneCursors = { ...(data.paneCursors || {}) };
    this.wsUrl = data.wsUrl || '';

    const wsOk = await this._tryConnectWebSocket(this.wsUrl);
    if (wsOk) {
      this.onStatus?.('ws');
    } else {
      this.onStatus?.('mcp-poll');
      this._startLongPollLoop('mcp-app');
    }

    const canMessageAgy = Boolean(this.hostCapabilities.message || this.hostCapabilities.updateModelContext);
    return {
      ...data,
      surface: canMessageAgy ? 'aux_pane' : 'global',
      canMessageAgy,
    };
  }

  _tryConnectWebSocket(url) {
    if (!url || typeof WebSocket !== 'function') return Promise.resolve(false);
    const sep = url.includes('?') ? '&' : '?';
    const replayUrl = `${url}${sep}sinceSeq=${encodeURIComponent(String(this.seq || 0))}&eventSeq=${encodeURIComponent(String(this.eventSeq || 0))}&paneCursors=${encodeURIComponent(JSON.stringify(this.paneCursors || {}))}`;
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        done(false);
      }, 1500);

      let ws;
      try {
        ws = new WebSocket(replayUrl);
      } catch {
        done(false);
        return;
      }

      ws.onopen = () => {
        this.ws = ws;
        this.wsConnected = true;
        done(true);
      };

      let replayBuffer = [];
      let replayInProgress = true;

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || '{}'));
          if (msg.type === 'hello' && Array.isArray(msg.panes)) {
            this.wsReadOnly = Boolean(msg.readOnly);
            this.onPanes?.(msg.panes);
            return;
          }
          if (msg.replaying) {
            // Buffer partial replay frames until `replay_complete` commits the entire batch atomically!
            replayBuffer.push(msg);
            return;
          }
          if (msg.type === 'replay_complete') {
            replayInProgress = false;
            const batch = replayBuffer;
            replayBuffer = [];
            for (const item of batch) {
              if (item.type === 'snapshot' && item.paneId && item.serializedB64) {
                this.onSnapshot?.(item.paneId, decodeBase64Bytes(item.serializedB64));
              } else if (item.type === 'pty_data' && item.paneId && item.dataB64) {
                this.onData?.(item.paneId, decodeBase64Bytes(item.dataB64));
              } else if (item.type === 'ac_event') {
                if (Array.isArray(item.panes)) this.onPanes?.(item.panes);
                if (item.event) this.onEvent?.(item.event);
              }
            }
            if (msg.seq && msg.seq > this.seq) this.seq = msg.seq;
            if (msg.eventSeq && msg.eventSeq > this.eventSeq) this.eventSeq = msg.eventSeq;
            if (msg.paneCursors && typeof msg.paneCursors === 'object') {
              for (const [pid, pseq] of Object.entries(msg.paneCursors)) {
                if (Number(pseq) > (this.paneCursors[pid] || 0)) this.paneCursors[pid] = Number(pseq);
              }
            }
            return;
          }
          if (replayInProgress) {
            replayBuffer.push(msg);
            return;
          }
          if (msg.type === 'snapshot' && msg.paneId && msg.serializedB64) {
            if (msg.seq && msg.seq > (this.paneCursors[msg.paneId] || 0)) this.paneCursors[msg.paneId] = msg.seq;
            if (msg.seq && msg.seq > this.seq) this.seq = msg.seq;
            this.onSnapshot?.(msg.paneId, decodeBase64Bytes(msg.serializedB64));
          } else if (msg.type === 'pty_data' && msg.paneId && msg.dataB64) {
            if (msg.seq && msg.seq > (this.paneCursors[msg.paneId] || 0)) this.paneCursors[msg.paneId] = msg.seq;
            if (msg.seq && msg.seq > this.seq) this.seq = msg.seq;
            this.onData?.(msg.paneId, decodeBase64Bytes(msg.dataB64));
          } else if (msg.type === 'ac_event') {
            if (msg.event?.seq && msg.event.seq > this.eventSeq) this.eventSeq = msg.event.seq;
            if (msg.event?.seq && msg.event.seq > this.seq) this.seq = msg.event.seq;
            if (Array.isArray(msg.panes)) this.onPanes?.(msg.panes);
            if (msg.event) this.onEvent?.(msg.event);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onerror = () => {
        if (!settled) done(false);
      };

      ws.onclose = () => {
        const wasConnected = this.wsConnected;
        this.wsConnected = false;
        this.ws = null;
        if (!settled) {
          done(false);
        } else if (wasConnected && !this.destroyed) {
          // Automatically fall back to MCP tool polling if WS drops
          this.onStatus?.('mcp-poll');
          this._startLongPollLoop('mcp-app');
        }
      };
    });
  }

  async _startLongPollLoop(kind) {
    if (this.pollingActive || this.destroyed) return;
    this.pollingActive = true;

    while (!this.destroyed && !this.wsConnected) {
      try {
        const res =
          kind === 'sidecar'
            ? await this._sidecarFetchJson('/api/stream/poll', {
                method: 'POST',
                body: { sinceSeq: this.seq, eventSeq: this.eventSeq, paneCursors: this.paneCursors, maxWaitMs: 3500 },
              })
            : await this._callMcpTool('ac_pty_poll', {
                sinceSeq: this.seq,
                eventSeq: this.eventSeq,
                paneCursors: this.paneCursors,
                maxWaitMs: 3000,
              });

        if (res?.seq && res.seq > this.seq) this.seq = res.seq;
        if (res?.eventSeq && res.eventSeq > this.eventSeq) this.eventSeq = res.eventSeq;
        if (res?.paneCursors && typeof res.paneCursors === 'object') {
          for (const [pid, pseq] of Object.entries(res.paneCursors)) {
            if (Number(pseq) > (this.paneCursors[pid] || 0)) this.paneCursors[pid] = Number(pseq);
          }
        }
        if (res?.resyncSnapshots) {
          for (const [paneId, snap] of Object.entries(res.resyncSnapshots)) {
            if (snap?.serializedB64) {
              this.onSnapshot?.(paneId, decodeBase64Bytes(snap.serializedB64));
            }
          }
        }
        if (res?.chunksByPane) {
          for (const [paneId, b64] of Object.entries(res.chunksByPane)) {
            if (b64) this.onData?.(paneId, decodeBase64Bytes(b64));
          }
        }
        if (Array.isArray(res?.panes)) this.onPanes?.(res.panes);
        if (Array.isArray(res?.events)) {
          for (const ev of res.events) this.onEvent?.(ev);
        }
      } catch {
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    this.pollingActive = false;
  }

  sendInput(paneId, text, { isHuman = true } = {}) {
    const dataB64 = encodeBase64Utf8(text);
    // Only write over WS if connected with a writable (non-read-only) stream;
    // scoped wsToken is read-only so MCP App writes go through host-authenticated ac_pty_write!
    if (this.wsConnected && !this.wsReadOnly && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'input', paneId, dataB64, isHuman }));
      return;
    }

    // Coalesce keystrokes per pane so concurrent writes stay <= 1 in-flight call
    const existing = this.writeBuffers.get(paneId) || '';
    this.writeBuffers.set(paneId, existing + text);
    if (!this.writeFlushTimer) {
      this.writeFlushTimer = setTimeout(() => {
        this.writeFlushTimer = null;
        this._flushWrites();
      }, 12);
    }
  }

  async _flushWrites() {
    if (this.writeInFlight || this.writeBuffers.size === 0) return;
    this.writeInFlight = true;
    try {
      while (this.writeBuffers.size > 0) {
        const entries = Array.from(this.writeBuffers.entries());
        this.writeBuffers.clear();
        for (const [paneId, text] of entries) {
          const dataB64 = encodeBase64Utf8(text);
          if (this.mode === 'sidecar') {
            await this._sidecarFetchJson(`/api/panes/${encodeURIComponent(paneId)}/input`, {
              method: 'POST',
              body: { dataB64, isHuman: true },
            });
          } else {
            await this._callMcpTool('ac_pty_write', { paneId, dataB64, isHuman: true });
          }
        }
      }
    } catch {
      // swallow transient input error
    } finally {
      this.writeInFlight = false;
      if (this.writeBuffers.size > 0) this._flushWrites();
    }
  }

  async resize(paneId, cols, rows) {
    if (this.wsConnected && !this.wsReadOnly && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'resize', paneId, cols, rows }));
      return;
    }
    if (this.mode === 'sidecar') {
      await this._sidecarFetchJson(`/api/panes/${encodeURIComponent(paneId)}/resize`, {
        method: 'POST',
        body: { cols, rows },
      });
    } else {
      await this._callMcpTool('ac_pty_resize', { paneId, cols, rows });
    }
  }

  async spawnPane(opts) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson('/api/panes/spawn', { method: 'POST', body: opts });
    }
    return this._callMcpTool('ac_pane_spawn', opts);
  }

  async closePane(paneId, { keepHidden = false } = {}) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson(`/api/panes/${encodeURIComponent(paneId)}/close`, {
        method: 'POST',
        body: { keepHidden },
      });
    }
    return this._callMcpTool('ac_pane_close', { paneId, keepHidden });
  }

  async setTakeover(paneId, enabled) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson(`/api/panes/${encodeURIComponent(paneId)}/takeover`, {
        method: 'POST',
        body: { enabled },
      });
    }
    return this._callMcpTool('ac_pty_control', { action: 'takeover', paneId, enabled });
  }

  async injectPrompt(paneId, prompt, { stageOnly = false } = {}) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson(`/api/panes/${encodeURIComponent(paneId)}/inject`, {
        method: 'POST',
        body: { prompt, stageOnly },
      });
    }
    return this._callMcpTool('ac_pane_send', { paneId, prompt, stageOnly });
  }

  async updateConfig(cwd, patch) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson('/api/setup', { method: 'POST', body: { cwd, ...patch } });
    }
    return this._callMcpTool('ac_pty_control', { action: 'update_config', cwd, ...patch });
  }

  async listWorktrees(cwd) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson(`/api/worktrees?cwd=${encodeURIComponent(cwd || '')}`);
    }
    return this._callMcpTool('ac_worktree_manage', { action: 'list', cwd });
  }

  async createWorktree(cwd, opts) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson('/api/worktrees/create', { method: 'POST', body: { cwd, ...opts } });
    }
    return this._callMcpTool('ac_worktree_manage', { action: 'create', cwd, ...opts });
  }

  async applyWorktree(cwd, worktreePath) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson('/api/worktrees/apply', { method: 'POST', body: { cwd, worktreePath } });
    }
    return this._callMcpTool('ac_worktree_manage', { action: 'apply', cwd, worktreePath });
  }

  async pruneWorktree(cwd, worktreePath, { deleteBranch = true, force = true } = {}) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson('/api/worktrees/prune', {
        method: 'POST',
        body: { cwd, worktreePath, deleteBranch, force },
      });
    }
    return this._callMcpTool('ac_worktree_manage', { action: 'prune', cwd, worktreePath, deleteBranch, force });
  }

  async setWorkspace(cwd) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson('/api/workspace', { method: 'POST', body: { cwd } });
    }
    return this._callMcpTool('ac_pty_control', { action: 'set_workspace', cwd });
  }

  async uploadImage(cwd, ext, dataB64) {
    if (this.mode === 'sidecar') {
      return this._sidecarFetchJson('/api/upload-image', { method: 'POST', body: { cwd, ext, dataB64 } });
    }
    return this._callMcpTool('ac_pty_control', { action: 'upload_image', cwd, ext, dataB64 });
  }

  async sendQuoteToAgy(text, { attachOnly = false, cwd = '' } = {}) {
    if (this.mode === 'sidecar' && window.sidecar?.agent?.sendMessage) {
      await window.sidecar.agent.sendMessage(text);
      return { ok: true, via: 'sidecar.agent.sendMessage' };
    }
    if (this.mcpApp) {
      if (attachOnly && this.hostCapabilities.updateModelContext) {
        await this.mcpApp.updateModelContext({ content: [{ type: 'text', text }] });
        return { ok: true, via: 'mcp.updateModelContext' };
      }
      if (this.hostCapabilities.message) {
        await this.mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
        return { ok: true, via: 'mcp.sendMessage' };
      }
      // Global surface fallback: save handoff file + copy pointer to clipboard
      const saved = await this._callMcpTool('ac_pty_control', { action: 'save_handoff', cwd, prefix: 'quote', content: text });
      try {
        await navigator.clipboard.writeText(saved?.path || text);
      } catch {}
      return { ok: true, via: 'handoff-file', path: saved?.path };
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {}
    return { ok: true, via: 'clipboard' };
  }

  destroy() {
    this.destroyed = true;
    try {
      this.ws?.close();
    } catch {}
  }
}
