# AC — Antigravity + Codex TUI + Claude Code TUI Plugin

AC bundles a persistent Python-PTY multi-agent daemon, unified dual-entrypoint MCP App BSP terminal workbench (`AC Workbench` in both Left Sidebar `global` and Right `aux_pane`), dynamic 3-way orchestration MCP server (`ac-hub`), skills, subagents, rules, and guarded lifecycle hooks into one self-contained Antigravity plugin.

## Quick Start
1. Run `ac_setup` to confirm `claude`, `codex`, `python3`, and OAuth subscription protection.
2. Open the unified BSP terminal panel via the left sidebar (**AC Workbench**), the right Aux Pane `+` menu, or by asking Antigravity to run `ac_open_panel`.
3. Ask Antigravity to run a dynamic `Plan -> Impl -> Adversarial Review` pipeline (`ac_orchestrate`) or a standalone `ac_review` / `ac_adversarial_review` / `ac_rescue`.
