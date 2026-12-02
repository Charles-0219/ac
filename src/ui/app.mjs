import {
  collectLeafIds,
  computeFlatGeometry,
  containsLeaf,
  createLeaf,
  removeNode,
  splitNode,
} from './bsp-layout.mjs';
import { AcTerminalHost } from './terminal-host.mjs';
import { AcTransport, decodeBase64Bytes } from './transport.mjs';

const state = {
  cwd: '',
  surface: 'global',
  transportKind: 'connecting',
  canMessageAgy: false,
  config: { oauthProtected: true, maxAutoRounds: 4, reviewGateEnabled: false },
  panes: new Map(),      // paneId -> summary
  hosts: new Map(),      // paneId -> AcTerminalHost
  paneEls: new Map(),    // paneId -> DOM element
  selections: new Map(), // paneId -> string
  bspRoot: null,
  hiddenIds: new Set(),
  focusedId: null,
  maximizedId: null,
  narrowVerticalSplit: false,
  splitDir: 'vertical',
  worktrees: [],
  tasks: [],
  composeOpen: false,
  composeStageOnly: true,
};

let transport = null;
let toastTimer = null;

function toast(msg) {
  const el = document.getElementById('ac-toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function isNarrow() {
  return window.innerWidth < 780;
}

function ensurePaneMounted(pane, snapshotB64 = '') {
  const stage = document.getElementById('ac-stage');
  if (!stage) return;

  if (!state.paneEls.has(pane.paneId)) {
    const wrapper = document.createElement('div');
    wrapper.className = 'ac-pane';
    wrapper.dataset.paneId = pane.paneId;

    wrapper.innerHTML = `
      <div class="ac-pane-frame">
        <div class="ac-pane-bar">
          <div class="ac-pane-meta">
            <span class="ac-dot" data-role="dot"></span>
            <span class="ac-pane-title" data-role="title"></span>
            <span class="ac-tag" data-role="sandbox"></span>
            <span class="ac-tag" data-role="branch"></span>
          </div>
          <div class="ac-pane-actions">
            <button class="ac-mini-btn" tabindex="-1" data-act="takeover" title="人工接管（暂停自动编排注入）">接管</button>
            <button class="ac-mini-btn" tabindex="-1" data-act="quote" title="引用当前窗格选中/内容回 AGY">引用→AGY</button>
            <button class="ac-mini-btn" tabindex="-1" data-act="max" title="最大化/还原">⤢</button>
            <button class="ac-mini-btn" tabindex="-1" data-act="hide" title="隐藏到后台保活">—</button>
            <button class="ac-mini-btn" tabindex="-1" data-act="close" title="关闭并终止 PTY">×</button>
          </div>
        </div>
        <div class="ac-term-slot" data-role="slot">
          <div class="ac-quote-float" data-role="quote-float">
            <button class="ac-btn ac-btn-active" tabindex="-1" data-act="quote-sel">引用选中 → AGY</button>
          </div>
        </div>
      </div>
    `;

    wrapper.addEventListener('mousedown', () => setFocus(pane.paneId));
    wrapper.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      e.stopPropagation();
      handlePaneAction(pane.paneId, btn.dataset.act);
    });

    stage.appendChild(wrapper);
    state.paneEls.set(pane.paneId, wrapper);

    const slot = wrapper.querySelector('[data-role="slot"]');
    const host = new AcTerminalHost({
      paneId: pane.paneId,
      containerEl: slot,
      onInput: (id, data) => transport?.sendInput(id, data, { isHuman: true }),
      onResize: (id, cols, rows) => transport?.resize(id, cols, rows),
      onSelection: (id, text) => {
        state.selections.set(id, text);
        const floatEl = wrapper.querySelector('[data-role="quote-float"]');
        if (floatEl) floatEl.classList.toggle('visible', Boolean(text && text.trim().length > 0));
      },
      onPasteImage: async (id, ext, dataB64) => {
        try {
          const saved = await transport.uploadImage(state.cwd, ext, dataB64);
          if (saved?.path) {
            transport.sendInput(id, `${saved.path} `, { isHuman: true });
            toast(`已保存粘贴图片并填入路径：${saved.path}`);
          }
        } catch (err) {
          toast(`图片粘贴失败：${err.message}`);
        }
      },
    });
    state.hosts.set(pane.paneId, host);

    if (snapshotB64) {
      host.restoreSnapshotBytes(decodeBase64Bytes(snapshotB64));
    }

    if (!pane.hidden && !containsLeaf(state.bspRoot, pane.paneId)) {
      if (!state.bspRoot) {
        state.bspRoot = createLeaf(pane.paneId);
      } else {
        const leaves = collectLeafIds(state.bspRoot);
        const anchor = state.focusedId && leaves.includes(state.focusedId) ? state.focusedId : leaves[leaves.length - 1];
        const dir = leaves.length === 1 ? 'vertical' : state.splitDir;
        state.bspRoot = splitNode(state.bspRoot, anchor, pane.paneId, dir);
      }
    }
    if (!state.focusedId) state.focusedId = pane.paneId;
  }

  state.panes.set(pane.paneId, pane);
  if (pane.hidden) {
    state.hiddenIds.add(pane.paneId);
    state.bspRoot = removeNode(state.bspRoot, pane.paneId);
  }
  updatePaneChrome(pane.paneId);
}

function updatePaneChrome(paneId) {
  const pane = state.panes.get(paneId);
  const el = state.paneEls.get(paneId);
  if (!pane || !el) return;

  const dot = el.querySelector('[data-role="dot"]');
  const title = el.querySelector('[data-role="title"]');
  const sandbox = el.querySelector('[data-role="sandbox"]');
  const branch = el.querySelector('[data-role="branch"]');
  const takeoverBtn = el.querySelector('[data-act="takeover"]');
  const maxBtn = el.querySelector('[data-act="max"]');

  if (dot) dot.className = `ac-dot ${pane.status || 'idle'}`;
  if (title) title.textContent = pane.title || pane.agent;
  if (sandbox) sandbox.textContent = pane.sandbox || pane.role || '';
  if (branch) {
    branch.textContent = pane.branch ? (pane.isWorktree ? `🌿 ${pane.branch}` : pane.branch) : '';
    branch.style.display = pane.branch ? '' : 'none';
  }
  if (takeoverBtn) {
    takeoverBtn.classList.toggle('active', Boolean(pane.humanOwned));
    takeoverBtn.textContent = pane.humanOwned ? '✋ 接管中' : '接管';
  }
  if (maxBtn) {
    maxBtn.textContent = state.maximizedId === paneId ? '⤡' : '⤢';
  }
  el.classList.toggle('focused', state.focusedId === paneId);
  el.classList.toggle('attention', pane.status === 'waiting_approval');
}

function syncPanesList(panesList) {
  const incomingIds = new Set(panesList.map((p) => p.paneId));
  for (const existingId of Array.from(state.panes.keys())) {
    if (!incomingIds.has(existingId)) {
      unmountPane(existingId);
    }
  }
  for (const p of panesList) {
    ensurePaneMounted(p);
  }
  renderLayout();
  renderHeaderAndBars();
}

function unmountPane(paneId) {
  const host = state.hosts.get(paneId);
  if (host) {
    host.dispose();
    state.hosts.delete(paneId);
  }
  const el = state.paneEls.get(paneId);
  if (el) {
    el.remove();
    state.paneEls.delete(paneId);
  }
  state.panes.delete(paneId);
  state.selections.delete(paneId);
  state.hiddenIds.delete(paneId);
  state.bspRoot = removeNode(state.bspRoot, paneId);
  if (state.maximizedId === paneId) state.maximizedId = null;
  if (state.focusedId === paneId) {
    const remaining = collectLeafIds(state.bspRoot);
    state.focusedId = remaining[0] || null;
  }
}

function setFocus(paneId) {
  if (!state.panes.has(paneId)) return;
  state.focusedId = paneId;
  for (const id of state.panes.keys()) updatePaneChrome(id);
  state.hosts.get(paneId)?.focus();
  renderNarrowBar();
}

function renderLayout() {
  const allIds = Array.from(state.panes.keys());
  const emptyEl = document.getElementById('ac-empty');
  const visibleLeaves = collectLeafIds(state.bspRoot);
  if (emptyEl) emptyEl.style.display = visibleLeaves.length === 0 ? 'flex' : 'none';

  const rects = computeFlatGeometry(state.bspRoot, {
    allPaneIds: allIds,
    maximizedId: state.maximizedId,
    narrowMode: isNarrow(),
    activeTabId: state.focusedId,
    narrowVerticalSplit: state.narrowVerticalSplit,
  });

  for (const [id, r] of Object.entries(rects)) {
    const el = state.paneEls.get(id);
    if (!el) continue;
    el.classList.toggle('ac-pane-hidden', !r.visible);
    if (r.visible) {
      el.style.left = `${r.left}%`;
      el.style.top = `${r.top}%`;
      el.style.width = `${r.width}%`;
      el.style.height = `${r.height}%`;
      state.hosts.get(id)?.scheduleFit();
    }
  }
}

function renderNarrowBar() {
  const bar = document.getElementById('ac-narrow-bar');
  if (!bar) return;
  const visibleLeaves = collectLeafIds(state.bspRoot);
  const show = isNarrow() && visibleLeaves.length > 0;
  bar.classList.toggle('visible', show);
  if (!show) return;

  const tabs = visibleLeaves
    .map((id) => {
      const p = state.panes.get(id);
      const active = !state.narrowVerticalSplit && state.focusedId === id;
      const badge = p?.status === 'waiting_approval' ? ' ⚠' : '';
      return `<button class="ac-btn ${active ? 'ac-btn-active' : ''}" tabindex="-1" data-tab="${id}">${p?.title || id}${badge}</button>`;
    })
    .join('');

  bar.innerHTML = `
    <div class="ac-header-group">${tabs}</div>
    <div class="ac-header-group">
      <button class="ac-btn ${state.narrowVerticalSplit ? 'ac-btn-active' : ''}" tabindex="-1" data-narrow="split">上下 50/50</button>
    </div>
  `;
}

function renderHeaderAndBars() {
  const waitingPanes = Array.from(state.panes.values()).filter((p) => p.status === 'waiting_approval');
  const attBtn = document.getElementById('btn-attention');
  if (attBtn) {
    if (waitingPanes.length > 0) {
      attBtn.style.display = '';
      attBtn.textContent = `⚠ ${waitingPanes.length} 待审批 (⌘⇧U)`;
    } else {
      attBtn.style.display = 'none';
    }
  }

  const oauthBtn = document.getElementById('btn-oauth');
  if (oauthBtn) {
    const on = Boolean(state.config?.oauthProtected);
    oauthBtn.className = `ac-btn ${on ? 'ac-btn-ok' : 'ac-btn-warn'}`;
    oauthBtn.textContent = on ? '🛡 OAuth' : '🔑 API';
  }

  const splitBtn = document.getElementById('btn-split-dir');
  if (splitBtn) {
    splitBtn.textContent = state.splitDir === 'vertical' ? '分屏: 左右' : '分屏: 上下';
  }

  const hiddenWrap = document.getElementById('ac-hidden-pills');
  if (hiddenWrap) {
    const hiddenItems = Array.from(state.hiddenIds)
      .map((id) => state.panes.get(id))
      .filter(Boolean);
    hiddenWrap.innerHTML = hiddenItems
      .map((p) => `<button class="ac-btn" tabindex="-1" data-restore="${p.paneId}">恢复: ${p.title}</button>`)
      .join('');
  }

  const statusText = document.getElementById('ac-footer-status');
  if (statusText) {
    const wtCount = state.worktrees.filter((w) => !w.isMain).length;
    statusText.textContent = `${state.surface} · ${state.transportKind} · ${state.panes.size} 窗格 · ${wtCount} Worktree`;
  }

  const cwdPill = document.getElementById('ac-cwd-label');
  if (cwdPill) {
    const parts = String(state.cwd || '').split('/').filter(Boolean);
    cwdPill.textContent = parts.slice(-2).join('/') || state.cwd || 'workspace';
    cwdPill.title = state.cwd;
  }

  renderNarrowBar();
}

async function spawnAgentPane(agent, extra = {}) {
  try {
    const res = await transport.spawnPane({
      agent,
      cwd: extra.cwd || state.cwd,
      role: extra.role || (agent === 'codex' ? 'reviewer' : 'writer'),
      sandbox: extra.sandbox || (agent === 'codex' ? 'read-only' : 'workspace-write'),
      oauthProtected: state.config.oauthProtected,
      ...extra,
    });
    if (res?.pane) {
      ensurePaneMounted(res.pane, res.snapshot?.serializedB64 || '');
      state.hiddenIds.delete(res.pane.paneId);
      setFocus(res.pane.paneId);
      renderLayout();
      renderHeaderAndBars();
      if (res.pane.writeConflictWarning) {
        toast(res.pane.writeConflictWarning);
      }
    }
  } catch (err) {
    toast(`启动 ${agent} 失败：${err.message}`);
  }
}

async function handlePaneAction(paneId, act) {
  if (act === 'takeover') {
    const cur = state.panes.get(paneId);
    const next = !cur?.humanOwned;
    const res = await transport.setTakeover(paneId, next);
    if (res?.pane) {
      state.panes.set(paneId, res.pane);
      updatePaneChrome(paneId);
      toast(next ? '已人工接管：暂停自动编排向此窗格注入' : '已交还给 AGY 自动编排');
    }
  } else if (act === 'quote' || act === 'quote-sel') {
    const sel = state.selections.get(paneId);
    const pane = state.panes.get(paneId);
    const payload = sel && sel.trim()
      ? `[From AC ${pane?.title || paneId}]\n\`\`\`\n${sel.trim()}\n\`\`\``
      : `[From AC ${pane?.title || paneId}] Please inspect pane ${paneId} (session: ${pane?.sessionId || 'live'}).`;
    const out = await transport.sendQuoteToAgy(payload, { attachOnly: true, cwd: state.cwd });
    toast(out.via === 'handoff-file' ? `已写入交接文件并复制路径：${out.path}` : '已将引用发送/挂载至 AGY 对话');
  } else if (act === 'max') {
    state.maximizedId = state.maximizedId === paneId ? null : paneId;
    for (const id of state.panes.keys()) updatePaneChrome(id);
    renderLayout();
  } else if (act === 'hide') {
    state.hiddenIds.add(paneId);
    state.bspRoot = removeNode(state.bspRoot, paneId);
    if (state.maximizedId === paneId) state.maximizedId = null;
    await transport.closePane(paneId, { keepHidden: true });
    const leaves = collectLeafIds(state.bspRoot);
    state.focusedId = leaves[0] || null;
    renderLayout();
    renderHeaderAndBars();
    toast('已隐藏窗格，后台 PTY 保持存活');
  } else if (act === 'close') {
    await transport.closePane(paneId, { keepHidden: false });
    unmountPane(paneId);
    renderLayout();
    renderHeaderAndBars();
  }
}

function jumpToAttentionPane() {
  const target = Array.from(state.panes.values()).find((p) => p.status === 'waiting_approval');
  if (!target) return toast('当前没有待审批窗格');
  if (state.hiddenIds.has(target.paneId)) {
    state.hiddenIds.delete(target.paneId);
    state.bspRoot = state.bspRoot ? splitNode(state.bspRoot, collectLeafIds(state.bspRoot)[0], target.paneId, state.splitDir) : createLeaf(target.paneId);
  }
  state.narrowVerticalSplit = false;
  setFocus(target.paneId);
  renderLayout();
}

function toggleComposeDrawer() {
  state.composeOpen = !state.composeOpen;
  const el = document.getElementById('ac-compose');
  if (el) {
    el.classList.toggle('open', state.composeOpen);
    if (state.composeOpen) {
      el.querySelector('textarea')?.focus();
    } else if (state.focusedId) {
      state.hosts.get(state.focusedId)?.focus();
    }
  }
  renderLayout();
}

async function init() {
  const root = document.getElementById('ac-root');
  root.innerHTML = `
    <div class="ac-header">
      <div class="ac-header-group">
        <span class="ac-brand">⚡ AC</span>
        <span class="ac-tag" id="ac-cwd-label">workspace</span>
        <button class="ac-btn ac-btn-warn" id="btn-attention" tabindex="-1" style="display:none">⚠ 待审批</button>
        <button class="ac-btn" id="btn-add-claude" tabindex="-1">+ Claude</button>
        <button class="ac-btn" id="btn-add-codex" tabindex="-1">+ Codex</button>
        <button class="ac-btn" id="btn-add-shell" tabindex="-1">+ Shell</button>
        <button class="ac-btn" id="btn-worktree" tabindex="-1" title="一键为当前改动新建隔离 Git Worktree 并打开新窗格">🌿 +Worktree</button>
      </div>
      <div class="ac-header-group">
        <div class="ac-header-group" id="ac-hidden-pills"></div>
        <button class="ac-btn" id="btn-split-dir" tabindex="-1">分屏: 左右</button>
        <button class="ac-btn ac-btn-ok" id="btn-oauth" tabindex="-1" title="切换 OAuth 订阅保护（屏蔽杂散 API Key）">🛡 OAuth</button>
        <button class="ac-btn" id="btn-compose" tabindex="-1" title="呼出原生中文安全输入抽屉 (Cmd+K)">⌨ 中文输入</button>
      </div>
    </div>

    <div class="ac-narrow-bar" id="ac-narrow-bar"></div>

    <div class="ac-stage" id="ac-stage">
      <div class="ac-empty-state" id="ac-empty">
        <div style="font-size:14px;font-weight:600;color:var(--color-text-primary,#e6edf3)">AC 纯净 BSP 多智能体终端工作台</div>
        <div>点击上方 <strong>+ Claude</strong> / <strong>+ Codex</strong> / <strong>+ Shell</strong> 启动活体终端，或由 AGY 自动编排拉起</div>
        <div style="display:flex;gap:8px;margin-top:4px">
          <button class="ac-btn ac-btn-active" id="btn-quick-pair" tabindex="-1">一键并排启动 Claude + Codex</button>
        </div>
      </div>
    </div>

    <div class="ac-compose" id="ac-compose">
      <div class="ac-compose-row">
        <textarea id="ac-compose-text" placeholder="原生中文安全输入（彻底避开 IME 误回车；超长文本自动走 .ac/handoffs/ 文件指针）..."></textarea>
        <div style="display:flex;flex-direction:column;gap:4px">
          <button class="ac-btn ac-btn-active" id="btn-compose-send" tabindex="-1">注入当前窗格</button>
          <label style="display:flex;align-items:center;gap:4px;font-size:11px;cursor:pointer">
            <input type="checkbox" id="chk-stage-only" checked /> 仅暂存
          </label>
        </div>
      </div>
    </div>

    <div class="ac-footer">
      <span>Alt+1..4 切窗格 · Ctrl+\\ 切焦点 · ⌘⇧U 跳待审批 · ⌘K 中文输入</span>
      <span id="ac-footer-status">connecting...</span>
    </div>
    <div class="ac-toast" id="ac-toast"></div>
  `;

  document.getElementById('btn-add-claude').addEventListener('click', () => spawnAgentPane('claude'));
  document.getElementById('btn-add-codex').addEventListener('click', () => spawnAgentPane('codex'));
  document.getElementById('btn-add-shell').addEventListener('click', () => spawnAgentPane('shell'));
  document.getElementById('btn-quick-pair').addEventListener('click', async () => {
    await spawnAgentPane('claude', { role: 'writer', sandbox: 'workspace-write' });
    await spawnAgentPane('codex', { role: 'reviewer', sandbox: 'read-only' });
  });
  document.getElementById('btn-attention').addEventListener('click', jumpToAttentionPane);
  document.getElementById('btn-compose').addEventListener('click', toggleComposeDrawer);
  document.getElementById('btn-split-dir').addEventListener('click', () => {
    state.splitDir = state.splitDir === 'vertical' ? 'horizontal' : 'vertical';
    renderHeaderAndBars();
  });

  document.getElementById('btn-oauth').addEventListener('click', async () => {
    const next = !state.config.oauthProtected;
    try {
      const res = await transport.updateConfig(state.cwd, { oauthProtected: next });
      if (res?.config) state.config = res.config;
      else state.config.oauthProtected = next;
      renderHeaderAndBars();
      toast(next ? '已开启 OAuth 订阅保护（新窗格剥离杂散 API Key）' : '已切换 API Key 透传模式');
    } catch (err) {
      toast(`切换失败：${err.message}`);
    }
  });

  document.getElementById('btn-worktree').addEventListener('click', async () => {
    try {
      const wt = await transport.createWorktree(state.cwd, { agent: 'worker', carryDirty: true });
      if (wt?.worktreePath) {
        await spawnAgentPane('claude', {
          cwd: wt.worktreePath,
          isWorktree: true,
          title: `Claude (${wt.branch})`,
        });
        toast(`已创建隔离 Worktree（携带脏改动）：${wt.branch}`);
      }
    } catch (err) {
      toast(`创建 Worktree 失败：${err.message}`);
    }
  });

  document.getElementById('ac-hidden-pills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-restore]');
    if (!btn) return;
    const id = btn.dataset.restore;
    state.hiddenIds.delete(id);
    if (!containsLeaf(state.bspRoot, id)) {
      const leaves = collectLeafIds(state.bspRoot);
      state.bspRoot = leaves.length > 0 ? splitNode(state.bspRoot, leaves[leaves.length - 1], id, state.splitDir) : createLeaf(id);
    }
    setFocus(id);
    renderLayout();
    renderHeaderAndBars();
  });

  document.getElementById('ac-narrow-bar').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      state.narrowVerticalSplit = false;
      setFocus(tab.dataset.tab);
      renderLayout();
      return;
    }
    const split = e.target.closest('[data-narrow="split"]');
    if (split) {
      state.narrowVerticalSplit = !state.narrowVerticalSplit;
      renderLayout();
      renderNarrowBar();
    }
  });

  document.getElementById('btn-compose-send').addEventListener('click', async () => {
    const ta = document.getElementById('ac-compose-text');
    const text = ta.value.trim();
    if (!text) return;
    if (!state.focusedId) return toast('请先打开或选中一个终端窗格');
    const stageOnly = document.getElementById('chk-stage-only').checked;
    try {
      const res = await transport.injectPrompt(state.focusedId, text, { stageOnly });
      ta.value = '';
      toast(res.queued ? `已排队（${res.reason}）` : stageOnly ? '已暂存到目标窗格输入框' : '已安全注入并发送');
      toggleComposeDrawer();
    } catch (err) {
      toast(`注入失败：${err.message}`);
    }
  });

  // Global keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.altKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      const idx = Number(e.key) - 1;
      const leaves = collectLeafIds(state.bspRoot);
      if (leaves[idx]) {
        state.narrowVerticalSplit = false;
        setFocus(leaves[idx]);
        renderLayout();
      }
    } else if (e.ctrlKey && e.key === '\\') {
      e.preventDefault();
      const leaves = collectLeafIds(state.bspRoot);
      if (leaves.length > 1) {
        const curIdx = leaves.indexOf(state.focusedId);
        const nextId = leaves[(curIdx + 1) % leaves.length];
        setFocus(nextId);
        renderLayout();
      }
    } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'u') {
      e.preventDefault();
      jumpToAttentionPane();
    } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      toggleComposeDrawer();
    }
  });

  window.addEventListener('resize', () => {
    renderLayout();
    renderHeaderAndBars();
  });

  transport = new AcTransport({
    onData: (paneId, bytes) => {
      state.hosts.get(paneId)?.writeBytes(bytes);
    },
    onSnapshot: (paneId, bytes) => {
      state.hosts.get(paneId)?.restoreSnapshotBytes(bytes);
    },
    onPanes: (panes) => syncPanesList(panes),
    onEvent: (ev) => {
      if (ev.type === 'waiting_approval') {
        toast(`⚠ ${ev.paneId} 等待审批：${ev.message || ''}`);
      }
    },
    onStatus: (kind) => {
      state.transportKind = kind;
      renderHeaderAndBars();
    },
    onWorkspaceChange: (nextCwd) => {
      if (nextCwd && nextCwd !== state.cwd) {
        state.cwd = nextCwd;
        renderHeaderAndBars();
      }
    },
  });

  try {
    const boot = await transport.connect();
    state.cwd = boot.cwd || '';
    state.surface = boot.surface || 'global';
    state.canMessageAgy = Boolean(boot.canMessageAgy);
    if (boot.config) state.config = boot.config;
    if (Array.isArray(boot.worktrees)) state.worktrees = boot.worktrees;
    if (Array.isArray(boot.tasks)) state.tasks = boot.tasks;

    if (Array.isArray(boot.panes)) {
      for (const p of boot.panes) {
        const snapB64 = boot.snapshots?.[p.paneId]?.serializedB64 || '';
        ensurePaneMounted(p, snapB64);
      }
    }
    renderLayout();
    renderHeaderAndBars();
  } catch (err) {
    toast(`连接 AC 守护进程失败：${err.message}`);
  }
}

init();
