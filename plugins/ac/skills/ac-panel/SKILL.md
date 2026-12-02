---
name: ac-panel
description: >-
  Use this skill when the user wants to open, focus, split, or control the
  unified AC BSP terminal workbench (live Codex TUI + Claude Code TUI + Shell)
  inside Antigravity's Global left sidebar or Right Aux Pane.
---

# AC Dual-Entrypoint BSP Workbench Panel

AC provides two live surfaces backed by the **exact same persistent PTY daemon** so switching views, collapsing panes, or changing conversations never kills running Codex or Claude Code sessions:

- **Left Sidebar Full-Page (`Global` MCP App)**: Wide BSP multi-pane split (`Claude | Codex | Shell`).
- **Right Side Pane (`Aux Pane` Sidecar)**: Docked beside AGY Chat with one-click Quote-to-AGY and direct workspace sync.

## Steps

1. Call `ac_open_panel` (pass `autoSpawnPair: true` if the user wants Claude Code + Codex started immediately).
2. Include a one-click Aux Pane pill link in your reply: `[AC](sidecar://ac/ac_panel/)`.
3. To manage live panes programmatically:
   - Spawn: `ac_pane_spawn(agent="claude"|"codex"|"shell", role="writer"|"reviewer", sandbox="workspace-write"|"read-only")`
   - Inject task safely (respects human takeover lock): `ac_pane_send(paneId, prompt, stageOnly?)`
   - Wait reactively (never poll): `ac_wait_event(paneIds, timeoutMs)`
   - Inspect clean VT screen + JSONL last output: `ac_pane_read(paneId)`
   - Hide (keep PTY alive) or close: `ac_pane_close(paneId, keepHidden)`

## Built-In Panel Shortcuts
- `Alt+1..4`: Jump focus to pane N
- `Ctrl+\`: Cycle focus across visible panes
- `Cmd+Shift+U`: Jump directly to any pane awaiting approval (`waiting_approval`)
- `Cmd+K`: Toggle native CJK-IME-safe compose drawer (supports pasting screenshots too)
