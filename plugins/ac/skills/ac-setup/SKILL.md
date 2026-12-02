---
name: ac-setup
description: >-
  Use this skill when the user wants to verify Codex and Claude Code
  installation, check OAuth subscription protection, configure auto-repair
  rounds, or enable/disable AC's optional Stop Review Gate hook.
---

# AC Setup, Diagnostics & Review Gate

Checks local readiness and configures workspace-scoped AC behavior without modifying `~/.claude/settings.json` or `~/.codex/config.toml`.

## Steps

1. Run `ac_setup(action="status")` to verify:
   - `claude` CLI, `codex` CLI, `python3` PTY runtime, `git`, and persistent daemon health
   - OAuth subscription protection (`oauthProtected`, enabled by default to strip stray `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`)
   - Current `maxAutoRounds` (default 4, range 1–5) and `reviewGateEnabled` (default `false`)
2. Toggle Stop Review Gate when requested:
   - Enable: `ac_setup(action="enable-review-gate")` — warn the user that an active Stop gate automatically reviews edited turns via read-only Codex and consumes Codex usage limits (still guarded against loops and unchanged diffs).
   - Disable: `ac_setup(action="disable-review-gate")`.
3. Update tuning parameters via `ac_setup(action="configure", oauthProtected?, maxAutoRounds?, allowDestructiveInWorktree?)`.
4. If either CLI is missing, guide the user clearly (`npm install -g @openai/codex` / `codex login`, or Claude Code CLI installation / `claude login`).
