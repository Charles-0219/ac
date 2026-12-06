---
name: ac-panel
description: >-
  Use this skill when the user wants to open, focus, split, or control the
  unified AC BSP terminal workbench (live Codex TUI + Claude Code TUI + Shell)
  inside Antigravity's Global left sidebar or Right Aux Pane.
---

# AC Visual Monitor & BSP Terminal Panel

AC v0.3.0 provides two native SEP-1865 MCP App entrypoints (both available in Left Sidebar `global` and Right `aux_pane`):

- **AC Monitor (`ac_open_panel`)**: Warm Paper / Dark Scroll visual dispatch monitor featuring sticky multi-color glowing progress bars, live command rows with inline sub-progress, syntax-highlighted red/green Diff with PR-style inline review comments & one-click Codex rework, official 5h/7d Codex quota ring (`account/rateLimits/read`), mid-turn Steer (`turn/steer`), pending approval/question cards, and 7-day telemetry analytics.
- **AC Terminal (`ac_open_terminal`)**: Full native interactive `xterm.js` BSP split terminal workbench (`Claude | Codex | Shell`) backed by the persistent Python-PTY daemon with `humanOwned` takeover locks.

## Steps

1. Call `ac_open_panel(cwd=...)` to open **AC Monitor** in the Right Aux Pane (or `ac_open_terminal(cwd=...)` for raw BSP terminals).
2. Dispatch tasks with live visual streaming via `ac_dispatch(prompt, executor?, sandbox?, worktree?, speed?, effort?)` (or `ac_rescue` / `ac_orchestrate`).
3. Guide an active Codex turn mid-flight with `ac_steer(runId, text)` or answer pending approval/question cards with `ac_reply(runId, interactionId, ...)`.
4. To manage live PTY panes programmatically:
   - Spawn: `ac_pane_spawn(agent="claude"|"codex"|"shell", role="writer"|"reviewer", sandbox="workspace-write"|"read-only")`
   - Inject task safely: `ac_pane_send(paneId, prompt, skills?, stageOnly?)`
   - Wait reactively: `ac_wait_event(paneIds, timeoutMs)`
   - Inspect screen: `ac_pane_read(paneId)`
   - Hide or close: `ac_pane_close(paneId, keepHidden)`

## Built-In Panel Shortcuts
- `Alt+1..4`: Jump focus to pane N
- `Ctrl+\`: Cycle focus across visible panes
- `Cmd+Shift+U`: Jump directly to any pane awaiting approval (`waiting_approval`)
- `Cmd+K`: Toggle native CJK-IME-safe compose drawer (supports pasting screenshots too)
