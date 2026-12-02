# AC — Antigravity + Codex TUI + Claude Code TUI Plugin

AC bundles a persistent Python-PTY multi-agent daemon, dual-entrypoint BSP terminal workbench (`Global` full-page sidebar + `Aux Pane` sidecar), dynamic 3-way orchestration MCP server (`ac-hub`), skills, subagents, rules, and guarded lifecycle hooks into one self-contained Antigravity plugin.

## Quick Start
1. Run `ac_setup` to confirm `claude`, `codex`, `python3`, and OAuth subscription protection.
2. Open the unified BSP terminal panel via the left sidebar (**AC Workbench**) or click `[AC](sidecar://ac/ac_panel/)` in chat.
3. Ask Antigravity to run a dynamic `Plan -> Impl -> Adversarial Review` pipeline (`ac_orchestrate`) or a standalone `ac_review` / `ac_adversarial_review` / `ac_rescue`.
