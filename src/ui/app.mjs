import {
  collectLeafIds,
  computeFlatGeometry,
  containsLeaf,
  createLeaf,
  removeNode,
  reorientTree,
  splitNode,
} from './bsp-layout.mjs';
import { AcTerminalHost } from './terminal-host.mjs';
import { AcTransport, decodeBase64Bytes } from './transport.mjs';

const ICONS = {
  brand: `<svg class="ac-brand-mark" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2.5"/><path d="M5 6.25 7.25 8.5 5 10.75M8.75 10.75H11.25"/></svg>`,
  plus: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 3.25v9.5M3.25 8h9.5"/></svg>`,
  single: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2"/></svg>`,
  splitV: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2"/><path d="M8 2.75v10.5"/></svg>`,
  splitH: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2"/><path d="M2.25 8h11.5"/></svg>`,
  more: `<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>`,
  quote: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 4.5H13v3.5M13 4.5 7.5 10M6.5 4.5H4a1.5 1.5 0 0 0-1.5 1.5v6A1.5 1.5 0 0 0 4 13.5h6a1.5 1.5 0 0 0 1.5-1.5V9.5"/></svg>`,
  max: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 2.75h3.25V6M6 13.25H2.75V10M13.25 2.75 9.25 6.75M2.75 13.25l4-4"/></svg>`,
  restore: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.25 6.75H12.5V3.5M6.75 9.25H3.5v3.25M13.25 2.75l-4 4M2.75 13.25l4-4"/></svg>`,
  hide: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3.5 8h9"/></svg>`,
  close: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5"/></svg>`,
  terminal: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5 6.5 8 3.5 11M8 11h4.5"/></svg>`,
  branch: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="3.75" r="1.5"/><circle cx="5" cy="12.25" r="1.5"/><circle cx="11.5" cy="6.25" r="1.5"/><path d="M5 5.25v5.5M5 10.75c0-2.25 6.5-1.25 6.5-3"/></svg>`,
  keyboard: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.75" y="3.75" width="12.5" height="8.5" rx="1.75"/><path d="M4.5 6.75h.01M7 6.75h.01M9.5 6.75h.01M11.5 6.75h.01M5 9.5h6"/></svg>`,
  shield: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.25 3 4.25v3.5c0 3.1 2.15 5.35 5 6 2.85-.65 5-2.9 5-6v-3.5L8 2.25Z"/></svg>`,
  pair: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="5" height="10" rx="1.25"/><rect x="9" y="3" width="5" height="10" rx="1.25"/></svg>`,
};

function isNarrow() {
  return window.innerWidth < 780;
}

const state = {
  cwd: '',
  isGit: true,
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
  secondaryId: null,
  maximizedId: null,
  layoutMode: isNarrow() ? 'single' : 'vertical', // 'single' | 'vertical' | 'horizontal'
  userPickedLayout: false,
  splitDir: 'vertical',
  openPopover: null, // 'worktree' | 'new' | 'more' | null
  editingWorkspace: false,
  worktrees: [],
  tasks: [],
  composeOpen: false,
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

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function shortTabLabel(pane) {
  const raw = String(pane?.title || pane?.agent || pane?.paneId || '');
  return raw
    .replace(/\s+TUI$/i, '')
    .replace(/^Claude Code$/i, 'Claude')
    .trim();
}

function getEffectiveLayoutMode() {
  if (state.maximizedId) return 'single';
  return state.layoutMode;
}

function setPopover(name, anchorEl = null) {
  const next = state.openPopover === name ? null : name;
  state.openPopover = next;
  if (!next) state.editingWorkspace = false;

  const wtMenu = document.getElementById('ac-menu-worktree');
  const newMenu = document.getElementById('ac-menu-new');
  const moreMenu = document.getElementById('ac-menu-more');
  const wtBtn = document.getElementById('btn-worktree-menu');
  const newBtn = document.getElementById('btn-new-menu');
  const moreBtn = document.getElementById('btn-more-menu');

  wtMenu?.classList.toggle('open', next === 'worktree');
  newMenu?.classList.toggle('open', next === 'new');
  moreMenu?.classList.toggle('open', next === 'more');
  wtBtn?.classList.toggle('open', next === 'worktree');
  newBtn?.classList.toggle('open', next === 'new');
  moreBtn?.classList.toggle('open', next === 'more');

  if (next && anchorEl) {
    const menu = next === 'worktree' ? wtMenu : next === 'new' ? newMenu : moreMenu;
    if (menu) {
      const rect = anchorEl.getBoundingClientRect();
      const rightOffset = Math.max(8, window.innerWidth - rect.right);
      menu.style.top = `${Math.round(rect.bottom + 5)}px`;
      menu.style.right = `${Math.round(rightOffset)}px`;
    }
  }

  if (next === 'worktree') {
    renderWorktreeMenu();
    refreshWorktreesQuietly();
  } else if (next === 'more') {
    renderMoreMenu();
  }
}

function closePopovers({ refocusTerminal = false } = {}) {
  if (!state.openPopover) return;
  setPopover(null);
  if (refocusTerminal && state.focusedId) {
    state.hosts.get(state.focusedId)?.focus();
  }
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
            <span class="ac-pane-sub" data-role="sub"></span>
          </div>
          <div class="ac-pane-actions">
            <button class="ac-mini-btn" tabindex="-1" data-act="takeover" title="人工接管（暂停自动编排注入）">接管</button>
            <button class="ac-mini-btn" tabindex="-1" data-act="quote" title="引用当前窗格内容回 AGY">${ICONS.quote}</button>
            <button class="ac-mini-btn" tabindex="-1" data-act="max" title="最大化 / 还原">${ICONS.max}</button>
            <button class="ac-mini-btn" tabindex="-1" data-act="hide" title="隐藏到后台保活">${ICONS.hide}</button>
            <button class="ac-mini-btn danger" tabindex="-1" data-act="close" title="关闭并终止 PTY">${ICONS.close}</button>
          </div>
        </div>
        <div class="ac-term-slot" data-role="slot">
          <div class="ac-quote-float" data-role="quote-float">
            <button class="ac-btn ac-btn-primary" tabindex="-1" data-act="quote-sel">引用选中 → AGY</button>
          </div>
        </div>
      </div>
    `;

    wrapper.addEventListener('mousedown', () => {
      closePopovers();
      setFocus(pane.paneId);
    });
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
        const anchor = leaves[leaves.length - 1];
        const dir = state.layoutMode === 'horizontal' ? 'horizontal' : state.splitDir;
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
  const sub = el.querySelector('[data-role="sub"]');
  const takeoverBtn = el.querySelector('[data-act="takeover"]');
  const maxBtn = el.querySelector('[data-act="max"]');

  if (dot) dot.className = `ac-dot ${pane.status || 'idle'}`;
  if (title) title.textContent = pane.title || pane.agent;
  if (sub) {
    const parts = [];
    if (pane.sandbox || pane.role) parts.push(pane.sandbox || pane.role);
    if (pane.branch) parts.push(pane.branch);
    sub.textContent = parts.length > 0 ? `· ${parts.join(' · ')}` : '';
  }
  if (takeoverBtn) {
    takeoverBtn.classList.toggle('active', Boolean(pane.humanOwned));
    takeoverBtn.textContent = pane.humanOwned ? '接管中' : '接管';
  }
  if (maxBtn) {
    const isMax = state.maximizedId === paneId || state.layoutMode === 'single';
    maxBtn.innerHTML = isMax ? ICONS.restore : ICONS.max;
    maxBtn.title = isMax ? '还原分屏' : '单屏最大化';
  }
  el.classList.toggle('focused', state.focusedId === paneId);
  el.classList.toggle('human-owned', Boolean(pane.humanOwned));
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
  if (state.secondaryId === paneId) state.secondaryId = null;
  if (state.focusedId === paneId) {
    const remaining = collectLeafIds(state.bspRoot);
    state.focusedId = remaining[0] || null;
  }
}

function setFocus(paneId, { focusTerminal = true } = {}) {
  if (!state.panes.has(paneId)) return;
  if (state.focusedId && state.focusedId !== paneId && !state.hiddenIds.has(state.focusedId)) {
    state.secondaryId = state.focusedId;
  }
  state.focusedId = paneId;
  for (const id of state.panes.keys()) updatePaneChrome(id);
  if (focusTerminal) state.hosts.get(paneId)?.focus();
  renderHeaderAndBars();
}

function computeCurrentRects() {
  const allIds = Array.from(state.panes.keys());
  return computeFlatGeometry(state.bspRoot, {
    allPaneIds: allIds,
    maximizedId: state.maximizedId,
    narrowMode: isNarrow(),
    activeTabId: state.focusedId,
    secondaryTabId: state.secondaryId,
    layoutMode: getEffectiveLayoutMode(),
  });
}

function renderLayout() {
  const emptyEl = document.getElementById('ac-empty');
  const visibleLeaves = collectLeafIds(state.bspRoot);
  if (emptyEl) emptyEl.style.display = visibleLeaves.length === 0 ? 'flex' : 'none';

  const rects = computeCurrentRects();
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

function applyLayoutMode(mode, { fromUser = true } = {}) {
  if (fromUser) state.userPickedLayout = true;
  state.maximizedId = null;
  state.layoutMode = mode;

  if (mode === 'vertical' || mode === 'horizontal') {
    state.splitDir = mode;
    if (state.bspRoot) {
      state.bspRoot = reorientTree(state.bspRoot, mode);
    }
    const visibleLeaves = collectLeafIds(state.bspRoot);
    if (fromUser && visibleLeaves.length < 2) {
      const label = mode === 'horizontal' ? '上下分屏' : '左右分屏';
      toast(`已设为${label}（新建第 2 个窗格后自动分屏）`);
    }
  }

  for (const id of state.panes.keys()) updatePaneChrome(id);
  renderLayout();
  renderHeaderAndBars();
}

async function refreshWorktreesQuietly() {
  if (!transport) return;
  try {
    const res = await transport.listWorktrees(state.cwd);
    if (typeof res?.cwd === 'string' && res.cwd) state.cwd = res.cwd;
    if (typeof res?.isGit === 'boolean') state.isGit = res.isGit;
    if (Array.isArray(res?.worktrees)) state.worktrees = res.worktrees;
    renderHeaderAndBars();
    if (state.openPopover === 'worktree') renderWorktreeMenu();
  } catch {
    // ignore background refresh error
  }
}

async function applyWorkspacePath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return;
  try {
    const res = await transport.setWorkspace(trimmed);
    if (res?.cwd) state.cwd = res.cwd;
    if (typeof res?.isGit === 'boolean') state.isGit = res.isGit;
    if (Array.isArray(res?.worktrees)) state.worktrees = res.worktrees;
    state.editingWorkspace = false;
    renderHeaderAndBars();
    if (state.openPopover === 'worktree') renderWorktreeMenu();
    if (state.openPopover === 'more') renderMoreMenu();
    toast(`已切换工作区：${state.cwd}`);
  } catch (err) {
    toast(`切换工作区失败：${err.message}`);
  }
}

function renderWorktreeMenu() {
  const menu = document.getElementById('ac-menu-worktree');
  if (!menu) return;

  const cwdText = state.cwd || 'workspace';
  const shortRepo = cwdText.split('/').filter(Boolean).slice(-1)[0] || cwdText;
  const isolated = state.worktrees.filter((w) => !w.isMain);

  const wsEditor =
    !state.isGit || state.editingWorkspace
      ? `
        <div class="ac-ws-form">
          ${!state.isGit ? '<div class="ac-ws-notice">当前目录不是 Git 仓库，请输入本地 Git 项目路径：</div>' : ''}
          <div class="ac-ws-input-row">
            <input class="ac-ws-input" id="ac-wt-cwd-input" type="text" value="${escapeHtml(cwdText)}" placeholder="/path/to/git-repo" />
            <button class="ac-ws-save" tabindex="-1" data-wt-act="save-cwd">应用</button>
          </div>
        </div>
      `
      : '';

  const createItems = state.isGit
    ? `
      <button class="ac-menu-item" tabindex="-1" data-wt-act="create-claude">
        <span class="ac-menu-item-main">${ICONS.branch}<span>新建 Worktree + Claude</span></span>
        <span class="ac-menu-hint">带脏改动</span>
      </button>
      <button class="ac-menu-item" tabindex="-1" data-wt-act="create-codex">
        <span class="ac-menu-item-main">${ICONS.branch}<span>新建 Worktree + Codex</span></span>
        <span class="ac-menu-hint">带脏改动</span>
      </button>
    `
    : '';

  const existingSection =
    isolated.length > 0
      ? `
        <div class="ac-menu-sep"></div>
        <div class="ac-menu-section">隔离 Worktree (${isolated.length})</div>
        ${isolated
          .map(
            (wt) => `
          <div class="ac-wt-row">
            <span class="ac-wt-branch" title="${escapeHtml(wt.worktreePath)}">${escapeHtml(wt.branch || wt.worktreePath.split('/').slice(-1)[0])}</span>
            <div class="ac-wt-actions">
              <button class="ac-mini-btn" tabindex="-1" data-wt-act="open" data-wt-path="${escapeHtml(wt.worktreePath)}" data-wt-branch="${escapeHtml(wt.branch || '')}" title="在此 Worktree 打开 Claude">打开</button>
              <button class="ac-mini-btn" tabindex="-1" data-wt-act="apply" data-wt-path="${escapeHtml(wt.worktreePath)}" title="合回主分支">合并</button>
              <button class="ac-mini-btn danger" tabindex="-1" data-wt-act="prune" data-wt-path="${escapeHtml(wt.worktreePath)}" title="删除 Worktree 及分支">${ICONS.close}</button>
            </div>
          </div>`,
          )
          .join('')}
      `
      : '';

  menu.innerHTML = `
    <div class="ac-menu-meta-row">
      <span class="ac-menu-meta" title="${escapeHtml(cwdText)}">${escapeHtml(shortRepo)}</span>
      <button class="ac-mini-btn" tabindex="-1" data-wt-act="toggle-cwd">${state.editingWorkspace ? '收起' : '切换目录'}</button>
    </div>
    ${wsEditor}
    ${createItems ? `<div class="ac-menu-sep"></div>${createItems}` : ''}
    ${existingSection}
  `;

  if (!state.isGit || state.editingWorkspace) {
    const input = menu.querySelector('#ac-wt-cwd-input');
    input?.focus();
    input?.select();
  }
}

function renderMoreMenu() {
  const menu = document.getElementById('ac-menu-more');
  if (!menu) return;

  const oauthOn = Boolean(state.config?.oauthProtected);
  const hiddenItems = Array.from(state.hiddenIds)
    .map((id) => state.panes.get(id))
    .filter(Boolean);
  const wtCount = state.worktrees.filter((w) => !w.isMain).length;
  const cwdText = state.cwd || 'workspace';

  const hiddenSection =
    hiddenItems.length > 0
      ? `
        <div class="ac-menu-sep"></div>
        <div class="ac-menu-section">后台保活窗格</div>
        ${hiddenItems
          .map(
            (p) => `
          <button class="ac-menu-item" tabindex="-1" data-restore="${escapeHtml(p.paneId)}">
            <span class="ac-menu-item-main"><span class="ac-dot hidden-dot"></span><span>恢复 ${escapeHtml(shortTabLabel(p))}</span></span>
          </button>`,
          )
          .join('')}
      `
      : '';

  const wsEditor = state.editingWorkspace
    ? `
      <div class="ac-ws-form">
        <div class="ac-ws-input-row">
          <input class="ac-ws-input" id="ac-more-cwd-input" type="text" value="${escapeHtml(cwdText)}" placeholder="/path/to/workspace" />
          <button class="ac-ws-save" tabindex="-1" data-more="save-cwd">应用</button>
        </div>
      </div>
    `
    : '';

  menu.innerHTML = `
    <div class="ac-menu-meta-row">
      <span class="ac-menu-meta" title="${escapeHtml(cwdText)}">${escapeHtml(cwdText)}</span>
      <button class="ac-mini-btn" tabindex="-1" data-more="toggle-cwd">${state.editingWorkspace ? '收起' : '切换'}</button>
    </div>
    ${wsEditor}
    <div class="ac-menu-sep"></div>
    <button class="ac-menu-item" tabindex="-1" data-more="compose">
      <span class="ac-menu-item-main">${ICONS.keyboard}<span>中文安全输入抽屉</span></span>
      <span class="ac-menu-hint">${state.composeOpen ? '已开' : '⌘K'}</span>
    </button>
    <button class="ac-menu-item" tabindex="-1" data-more="oauth" role="switch" aria-checked="${oauthOn ? 'true' : 'false'}">
      <span class="ac-menu-item-main">${ICONS.shield}<span>OAuth 订阅保护</span></span>
      <span class="ac-switch ${oauthOn ? 'on' : ''}"></span>
    </button>
    ${hiddenSection}
    <div class="ac-menu-sep"></div>
    <div class="ac-menu-shortcuts">
      <span>Alt+1..4 切窗格</span>
      <span>Ctrl+\\ 切焦点</span>
      <span>⌘⇧U 跳待审批</span>
      <span>⌘K 中文输入</span>
    </div>
    <div class="ac-menu-meta">${escapeHtml(state.surface)} · ${escapeHtml(state.transportKind)} · ${state.panes.size} 窗格 · ${wtCount} Worktree</div>
  `;

  if (state.editingWorkspace) {
    const input = menu.querySelector('#ac-more-cwd-input');
    input?.focus();
    input?.select();
  }
}

function renderHeaderAndBars() {
  const waitingPanes = Array.from(state.panes.values()).filter((p) => p.status === 'waiting_approval');
  const attBtn = document.getElementById('btn-attention');
  if (attBtn) {
    attBtn.classList.toggle('visible', waitingPanes.length > 0);
    if (waitingPanes.length > 0) {
      attBtn.textContent = `待审批 (${waitingPanes.length})`;
    }
  }

  const cwdInline = document.getElementById('ac-cwd-label');
  if (cwdInline) {
    const parts = String(state.cwd || '').split('/').filter(Boolean);
    const shortCwd = parts.slice(-1)[0] || state.cwd || '';
    cwdInline.textContent = shortCwd;
    cwdInline.title = state.cwd || '';
    cwdInline.style.display = state.panes.size === 0 && shortCwd ? '' : 'none';
  }

  const divider = document.getElementById('ac-brand-divider');
  if (divider) {
    divider.style.display = state.panes.size > 0 ? '' : 'none';
  }

  // Inline pane tabs inside the single header
  const tabsEl = document.getElementById('ac-tabs');
  if (tabsEl) {
    const rects = computeCurrentRects();
    const visibleLeaves = collectLeafIds(state.bspRoot);
    const orderedIds = [...visibleLeaves, ...Array.from(state.hiddenIds).filter((id) => state.panes.has(id))];
    tabsEl.innerHTML = orderedIds
      .map((id) => {
        const p = state.panes.get(id);
        if (!p) return '';
        const isHidden = state.hiddenIds.has(id);
        const isFocused = !isHidden && state.focusedId === id;
        const isVisible = Boolean(rects[id]?.visible);
        const isAttention = p.status === 'waiting_approval';
        const dotClass = isHidden ? 'ac-dot hidden-dot' : `ac-dot ${p.status || 'idle'}`;
        const classes = [
          'ac-tab',
          isFocused ? 'focused' : '',
          isVisible ? 'visible-pane' : '',
          isHidden ? 'hidden-pane' : '',
          isAttention ? 'attention' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const tip = `${p.title || p.agent}${p.sandbox ? ` (${p.sandbox})` : ''}${isHidden ? ' · 后台保活，点击恢复' : ''}`;
        return `<button class="${classes}" tabindex="-1" data-tab="${escapeHtml(id)}" title="${escapeHtml(tip)}"><span class="${dotClass}"></span><span>${escapeHtml(shortTabLabel(p))}</span></button>`;
      })
      .join('');
  }

  // Segmented layout switch state
  const effMode = getEffectiveLayoutMode();
  const seg = document.getElementById('ac-layout-seg');
  if (seg) {
    for (const btn of seg.querySelectorAll('[data-layout]')) {
      btn.classList.toggle('active', btn.dataset.layout === effMode);
    }
  }

  // Worktree count indicator beside branch icon
  const wtCountEl = document.getElementById('ac-wt-count');
  if (wtCountEl) {
    const wtCount = state.worktrees.filter((w) => !w.isMain).length;
    wtCountEl.textContent = wtCount > 0 ? String(wtCount) : '';
    wtCountEl.classList.toggle('visible', wtCount > 0);
  }

  // More menu indicator pip (amber if OAuth OFF; blue if compose drawer open)
  const morePip = document.getElementById('ac-more-pip');
  if (morePip) {
    if (!state.config?.oauthProtected) {
      morePip.className = 'ac-status-pip warn';
    } else if (state.composeOpen) {
      morePip.className = 'ac-status-pip info';
    } else {
      morePip.className = 'ac-status-pip';
    }
  }

  if (state.openPopover === 'more' && !state.editingWorkspace) {
    renderMoreMenu();
  } else if (state.openPopover === 'worktree' && !state.editingWorkspace) {
    renderWorktreeMenu();
  }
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

function restoreHiddenPane(paneId) {
  if (!state.panes.has(paneId)) return;
  state.hiddenIds.delete(paneId);
  if (!containsLeaf(state.bspRoot, paneId)) {
    const leaves = collectLeafIds(state.bspRoot);
    const dir = state.layoutMode === 'horizontal' ? 'horizontal' : state.splitDir;
    state.bspRoot = leaves.length > 0 ? splitNode(state.bspRoot, leaves[leaves.length - 1], paneId, dir) : createLeaf(paneId);
  }
  setFocus(paneId);
  renderLayout();
  renderHeaderAndBars();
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
    toast(out.via === 'handoff-file' ? `已写入交接文件并复制路径：${out.path}` : '已将引用附带至 AGY 对话');
  } else if (act === 'max') {
    if (state.maximizedId === paneId || state.layoutMode === 'single') {
      state.maximizedId = null;
      applyLayoutMode(state.splitDir || 'vertical', { fromUser: true });
    } else {
      state.maximizedId = paneId;
      setFocus(paneId);
      renderLayout();
      renderHeaderAndBars();
    }
  } else if (act === 'hide') {
    state.hiddenIds.add(paneId);
    state.bspRoot = removeNode(state.bspRoot, paneId);
    if (state.maximizedId === paneId) state.maximizedId = null;
    if (state.secondaryId === paneId) state.secondaryId = null;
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
    restoreHiddenPane(target.paneId);
    return;
  }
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
  renderHeaderAndBars();
  renderLayout();
}

async function toggleOauthProtection() {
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
}

async function spawnWorktreeAgent(agent = 'claude') {
  try {
    const wt = await transport.createWorktree(state.cwd, { agent, carryDirty: true });
    if (Array.isArray(wt?.worktrees)) state.worktrees = wt.worktrees;
    if (wt?.worktreePath) {
      await spawnAgentPane(agent, {
        cwd: wt.worktreePath,
        role: 'writer',
        sandbox: 'workspace-write',
        isWorktree: true,
        title: `${agent === 'codex' ? 'Codex' : 'Claude'} (${wt.branch})`,
      });
      renderHeaderAndBars();
      toast(`已创建隔离 Worktree（携带脏改动）：${wt.branch}`);
    }
  } catch (err) {
    if (/Not a git repository|不是 Git 仓库/i.test(err?.message || '')) {
      state.isGit = false;
      state.editingWorkspace = true;
      setPopover('worktree', document.getElementById('btn-worktree-menu'));
    }
    toast(`创建 Worktree 失败：${err.message}`);
  }
}

async function init() {
  const root = document.getElementById('ac-root');
  root.innerHTML = `
    <div class="ac-header">
      <div class="ac-header-left">
        <span class="ac-brand" title="AC Workbench">${ICONS.brand}<span>AC</span></span>
        <span class="ac-cwd-inline" id="ac-cwd-label"></span>
        <span class="ac-divider" id="ac-brand-divider" style="display:none"></span>
        <div class="ac-tabs" id="ac-tabs"></div>
      </div>
      <div class="ac-header-right">
        <button class="ac-attention-btn" id="btn-attention" tabindex="-1" title="跳转到待审批窗格 (⌘⇧U)"></button>
        <button class="ac-icon-btn" id="btn-worktree-menu" tabindex="-1" title="隔离 Git Worktree" aria-haspopup="menu">
          ${ICONS.branch}
          <span class="ac-icon-count" id="ac-wt-count"></span>
        </button>
        <button class="ac-icon-btn" id="btn-new-menu" tabindex="-1" title="新建终端窗格" aria-haspopup="menu">${ICONS.plus}</button>
        <div class="ac-seg" id="ac-layout-seg" role="group" aria-label="布局切换">
          <button class="ac-seg-btn" tabindex="-1" data-layout="single" title="单屏聚焦">${ICONS.single}</button>
          <button class="ac-seg-btn" tabindex="-1" data-layout="vertical" title="左右分屏">${ICONS.splitV}</button>
          <button class="ac-seg-btn" tabindex="-1" data-layout="horizontal" title="上下分屏">${ICONS.splitH}</button>
        </div>
        <button class="ac-icon-btn" id="btn-more-menu" tabindex="-1" title="设置、中文输入与快捷键" aria-haspopup="menu">
          ${ICONS.more}
          <span class="ac-status-pip" id="ac-more-pip"></span>
        </button>
      </div>
    </div>

    <div class="ac-stage" id="ac-stage">
      <div class="ac-empty-state" id="ac-empty">
        <div class="ac-empty-title">多智能体终端工作台</div>
        <div class="ac-empty-desc">在同一工作区内并排运行 Claude Code、Codex 与 Shell，切页或折叠侧栏均保持会话存活。</div>
        <button class="ac-btn ac-btn-primary" id="btn-quick-pair" tabindex="-1">并排启动 Claude + Codex</button>
        <div class="ac-empty-links">
          <button class="ac-link-btn" id="btn-empty-claude" tabindex="-1">Claude Code</button>
          <span>·</span>
          <button class="ac-link-btn" id="btn-empty-codex" tabindex="-1">Codex</button>
          <span>·</span>
          <button class="ac-link-btn" id="btn-empty-shell" tabindex="-1">Shell</button>
        </div>
      </div>
    </div>

    <div class="ac-compose" id="ac-compose">
      <div class="ac-compose-row">
        <textarea id="ac-compose-text" placeholder="原生中文安全输入（避开 IME 误回车；超长文本自动走 .ac/handoffs/ 文件指针）..."></textarea>
        <div class="ac-compose-side">
          <button class="ac-btn ac-btn-primary" id="btn-compose-send" tabindex="-1">注入当前窗格</button>
          <label class="ac-compose-check">
            <input type="checkbox" id="chk-stage-only" checked /> 仅暂存
          </label>
        </div>
      </div>
    </div>

    <div class="ac-popover" id="ac-menu-worktree" role="menu"></div>

    <div class="ac-popover" id="ac-menu-new" role="menu">
      <button class="ac-menu-item" tabindex="-1" data-spawn="claude">
        <span class="ac-menu-item-main">${ICONS.terminal}<span>Claude Code</span></span>
        <span class="ac-menu-hint">Writer</span>
      </button>
      <button class="ac-menu-item" tabindex="-1" data-spawn="codex">
        <span class="ac-menu-item-main">${ICONS.terminal}<span>Codex</span></span>
        <span class="ac-menu-hint">Read-only</span>
      </button>
      <button class="ac-menu-item" tabindex="-1" data-spawn="shell">
        <span class="ac-menu-item-main">${ICONS.terminal}<span>Shell 终端</span></span>
      </button>
      <div class="ac-menu-sep"></div>
      <button class="ac-menu-item" tabindex="-1" data-spawn="pair">
        <span class="ac-menu-item-main">${ICONS.pair}<span>并排启动 Claude + Codex</span></span>
      </button>
    </div>

    <div class="ac-popover" id="ac-menu-more" role="menu"></div>
    <div class="ac-toast" id="ac-toast"></div>
  `;

  // Header controls
  document.getElementById('btn-attention').addEventListener('click', () => {
    closePopovers();
    jumpToAttentionPane();
  });

  document.getElementById('btn-worktree-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    setPopover('worktree', e.currentTarget);
  });

  document.getElementById('btn-new-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    setPopover('new', e.currentTarget);
  });

  document.getElementById('btn-more-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    setPopover('more', e.currentTarget);
  });

  document.getElementById('ac-layout-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-layout]');
    if (!btn) return;
    closePopovers();
    applyLayoutMode(btn.dataset.layout, { fromUser: true });
  });

  document.getElementById('ac-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    closePopovers();
    const id = tab.dataset.tab;
    if (state.hiddenIds.has(id)) {
      restoreHiddenPane(id);
      return;
    }
    if (state.maximizedId && state.maximizedId !== id) {
      state.maximizedId = id;
    }
    setFocus(id);
    renderLayout();
  });

  // Worktree popover actions
  const wtMenuEl = document.getElementById('ac-menu-worktree');
  wtMenuEl.addEventListener('click', async (e) => {
    const item = e.target.closest('[data-wt-act]');
    if (!item) return;
    e.stopPropagation();
    const act = item.dataset.wtAct;
    if (act === 'toggle-cwd') {
      state.editingWorkspace = !state.editingWorkspace;
      renderWorktreeMenu();
      return;
    }
    if (act === 'save-cwd') {
      const input = wtMenuEl.querySelector('#ac-wt-cwd-input');
      await applyWorkspacePath(input?.value || '');
      return;
    }
    if (act === 'create-claude') {
      closePopovers();
      await spawnWorktreeAgent('claude');
      return;
    }
    if (act === 'create-codex') {
      closePopovers();
      await spawnWorktreeAgent('codex');
      return;
    }
    const wtPath = item.dataset.wtPath || '';
    const wtBranch = item.dataset.wtBranch || '';
    if (act === 'open' && wtPath) {
      closePopovers();
      await spawnAgentPane('claude', {
        cwd: wtPath,
        role: 'writer',
        sandbox: 'workspace-write',
        isWorktree: true,
        title: `Claude (${wtBranch || wtPath.split('/').slice(-1)[0]})`,
      });
    } else if (act === 'apply' && wtPath) {
      try {
        const res = await transport.applyWorktree(state.cwd, wtPath);
        if (Array.isArray(res?.worktrees)) state.worktrees = res.worktrees;
        renderWorktreeMenu();
        renderHeaderAndBars();
        toast('已将 Worktree 改动合并回主工作区');
      } catch (err) {
        toast(`合并失败：${err.message}`);
      }
    } else if (act === 'prune' && wtPath) {
      try {
        const res = await transport.pruneWorktree(state.cwd, wtPath, { deleteBranch: true, force: true });
        if (Array.isArray(res?.worktrees)) state.worktrees = res.worktrees;
        renderWorktreeMenu();
        renderHeaderAndBars();
        toast('已清理该隔离 Worktree');
      } catch (err) {
        toast(`清理失败：${err.message}`);
      }
    }
  });
  wtMenuEl.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter' && e.target?.id === 'ac-wt-cwd-input') {
      e.preventDefault();
      await applyWorkspacePath(e.target.value);
    }
  });

  // New-pane popover actions
  document.getElementById('ac-menu-new').addEventListener('click', async (e) => {
    const item = e.target.closest('[data-spawn]');
    if (!item) return;
    e.stopPropagation();
    closePopovers();
    const kind = item.dataset.spawn;
    if (kind === 'claude') {
      await spawnAgentPane('claude', { role: 'writer', sandbox: 'workspace-write' });
    } else if (kind === 'codex') {
      await spawnAgentPane('codex', { role: 'reviewer', sandbox: 'read-only' });
    } else if (kind === 'shell') {
      await spawnAgentPane('shell', { role: 'shell', sandbox: 'workspace-write' });
    } else if (kind === 'pair') {
      await spawnAgentPane('claude', { role: 'writer', sandbox: 'workspace-write' });
      await spawnAgentPane('codex', { role: 'reviewer', sandbox: 'read-only' });
    }
  });

  // More / Settings popover actions
  const moreMenuEl = document.getElementById('ac-menu-more');
  moreMenuEl.addEventListener('click', async (e) => {
    const restoreBtn = e.target.closest('[data-restore]');
    if (restoreBtn) {
      e.stopPropagation();
      closePopovers();
      restoreHiddenPane(restoreBtn.dataset.restore);
      return;
    }
    const item = e.target.closest('[data-more]');
    if (!item) return;
    e.stopPropagation();
    if (item.dataset.more === 'toggle-cwd') {
      state.editingWorkspace = !state.editingWorkspace;
      renderMoreMenu();
    } else if (item.dataset.more === 'save-cwd') {
      const input = moreMenuEl.querySelector('#ac-more-cwd-input');
      await applyWorkspacePath(input?.value || '');
    } else if (item.dataset.more === 'compose') {
      closePopovers();
      toggleComposeDrawer();
    } else if (item.dataset.more === 'oauth') {
      await toggleOauthProtection();
    }
  });
  moreMenuEl.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter' && e.target?.id === 'ac-more-cwd-input') {
      e.preventDefault();
      await applyWorkspacePath(e.target.value);
    }
  });

  // Empty-state quick launchers
  document.getElementById('btn-quick-pair').addEventListener('click', async () => {
    await spawnAgentPane('claude', { role: 'writer', sandbox: 'workspace-write' });
    await spawnAgentPane('codex', { role: 'reviewer', sandbox: 'read-only' });
  });
  document.getElementById('btn-empty-claude').addEventListener('click', () =>
    spawnAgentPane('claude', { role: 'writer', sandbox: 'workspace-write' }),
  );
  document.getElementById('btn-empty-codex').addEventListener('click', () =>
    spawnAgentPane('codex', { role: 'reviewer', sandbox: 'read-only' }),
  );
  document.getElementById('btn-empty-shell').addEventListener('click', () =>
    spawnAgentPane('shell', { role: 'shell', sandbox: 'workspace-write' }),
  );

  // Compose drawer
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

  // Dismiss popovers on outside click
  document.addEventListener('mousedown', (e) => {
    if (!state.openPopover) return;
    if (
      e.target.closest('.ac-popover') ||
      e.target.closest('#btn-worktree-menu') ||
      e.target.closest('#btn-new-menu') ||
      e.target.closest('#btn-more-menu')
    ) {
      return;
    }
    closePopovers();
  });

  // Global keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && state.openPopover) {
      e.preventDefault();
      closePopovers({ refocusTerminal: true });
      return;
    }
    if (e.altKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      closePopovers();
      const idx = Number(e.key) - 1;
      const leaves = collectLeafIds(state.bspRoot);
      if (leaves[idx]) {
        setFocus(leaves[idx]);
        renderLayout();
      }
    } else if (e.ctrlKey && e.key === '\\') {
      e.preventDefault();
      closePopovers();
      const leaves = collectLeafIds(state.bspRoot);
      if (leaves.length > 1) {
        const curIdx = leaves.indexOf(state.focusedId);
        const nextId = leaves[(curIdx + 1) % leaves.length];
        setFocus(nextId);
        renderLayout();
      }
    } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'u') {
      e.preventDefault();
      closePopovers();
      jumpToAttentionPane();
    } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      closePopovers();
      toggleComposeDrawer();
    }
  });

  window.addEventListener('resize', () => {
    closePopovers();
    if (!state.userPickedLayout) {
      state.layoutMode = isNarrow() ? 'single' : 'vertical';
    }
    renderLayout();
    renderHeaderAndBars();
  });

  renderHeaderAndBars();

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
        toast(`${ev.paneId} 等待审批：${ev.message || ''}`);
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
        refreshWorktreesQuietly();
      }
    },
  });

  try {
    const boot = await transport.connect();
    state.cwd = boot.cwd || '';
    if (typeof boot.isGit === 'boolean') state.isGit = boot.isGit;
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
