# AC (Antigravity + Codex TUI + Claude TUI) Collaboration Rules

When the **AC** plugin is enabled, follow these operational guidelines:

1. **Prefer `ac-hub` MCP Tools Over Raw Shell Calls**: Always invoke `ac_orchestrate`, `ac_review`, `ac_adversarial_review`, `ac_rescue`, `ac_pane_*`, `ac_wait_event`, `ac_worktree_manage`, `ac_job_*`, and `ac_setup` through the `ac-hub` MCP server rather than calling `codex` or `claude` directly inside the networkless terminal sandbox.
2. **Unified Live BSP Workbench (`AC Workbench` MCP App)**:
   - Whenever the user wants to watch or take over live Claude Code TUI and Codex TUI panes, call `ac_open_panel` (pass the current workspace `cwd` so the unified **AC Workbench** opens/focuses in the Right Aux Pane and stays synced with the Left Sidebar full-page view).
   - Respect manual human takeover (`humanOwned`): if `ac_pane_send` reports a pane is queued because the user is typing or took over, do NOT pass `force: true`; notify the user and wait until they hand control back.
3. **Dynamic 3-Way Orchestration, Pinned Skills & Redaction Rule**:
   - Route tasks dynamically via `ac_orchestrate`: Claude Code excels at broad architecture/multi-file refactors; Codex excels at deep bug hunting, concurrency, algorithmic fixes, and skeptical reviews; high-stakes ambiguous tasks benefit from `dual-worktree-race`.
   - **Per-Task Pinned Skills**: Pass `skills: ["<name>" | "<namespace>/<name>"]` to `ac_pane_send`, `ac_rescue`, or `ac_orchestrate` when the user wants Claude Code or Codex to follow a specific Skill (e.g. `demolab/gemini-frontend-design`). AC pins an immutable snapshot inside the target workspace/worktree `.ac/handoffs/skills/` without mutating global CLI configs.
   - **Anti-Sycophancy Redaction**: When invoking `ac_adversarial_review`, pass ONLY the raw acceptance criteria/spec and real git diff — NEVER pass the implementer's narrative rationale or self-assessment.
4. **Read-Only Review Discipline & Zero-Polling Wait**:
   - Reviews and adversarial reviews MUST stay strictly `read-only`.
   - When waiting on live panes, use reactive `ac_wait_event` — never poll `ac_pane_read` in a loop.
5. **Workspace & Command Safety Baseline**:
   - In shared workspaces, avoid running two write-capable agents concurrently; use `ac_worktree_manage(action="create")` for parallel editing (and never run `git stash` inside worktrees).
   - Never bypass destructive command guards (`git push --force`, `rm -rf` on root/home/parent, out-of-workspace writes) without explicit user approval.
   - Keep OAuth subscription protection enabled unless the user explicitly chooses API-key billing.
