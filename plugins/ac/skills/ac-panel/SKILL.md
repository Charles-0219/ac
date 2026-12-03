---
name: ac-panel
description: >-
  Use this skill when the user wants to open, focus, split, or control the
  unified AC BSP terminal workbench (live Codex TUI + Claude Code TUI + Shell)
  inside Antigravity's Global left sidebar or Right Aux Pane.
---

# AC Unified MCP App BSP Workbench Panel

AC provides two live MCP App entrypoints (`AC Workbench`) backed by the **exact same persistent PTY daemon** so switching views, collapsing panes, or changing conversations never kills running Codex or Claude Code sessions:

- **Left Sidebar Full-Page (`global`)**: Wide BSP multi-pane split (`Claude | Codex | Shell`).
- **Right Side Pane (`aux_pane`)**: Docked beside AGY Chat, auto-opened when `ac_open_panel` runs, with native `Quote → AGY` (`updateModelContext`) and live theme sync.

## Steps

1. Call `ac_open_panel` (pass `cwd` for the current workspace and `autoSpawnPair: true` if the user wants Claude Code + Codex started immediately). Calling `ac_open_panel` opens or focuses **AC Workbench** in the Right Aux Pane automatically.
2. To manage live panes programmatically:
   - Spawn: `ac_pane_spawn(agent="claude"|"codex"|"shell", role="writer"|"reviewer", sandbox="workspace-write"|"read-only")`
   - Inject task safely (respects human takeover lock; supports optional pinned `skills: ["demolab/gemini-frontend-design"]`): `ac_pane_send(paneId, prompt, skills?, stageOnly?)`
   - Wait reactively (never poll): `ac_wait_event(paneIds, timeoutMs)`
   - Inspect clean VT screen + JSONL last output: `ac_pane_read(paneId)`
   - Hide (keep PTY alive) or close: `ac_pane_close(paneId, keepHidden)`

## Built-In Panel Shortcuts
- `Alt+1..4`: Jump focus to pane N
- `Ctrl+\`: Cycle focus across visible panes
- `Cmd+Shift+U`: Jump directly to any pane awaiting approval (`waiting_approval`)
- `Cmd+K`: Toggle native CJK-IME-safe compose drawer (supports pasting screenshots too)
