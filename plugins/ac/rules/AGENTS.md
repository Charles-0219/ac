# AC (Antigravity + Codex App-Server Monitor + Claude Code) Collaboration Rules

When the **AC** plugin is enabled, follow these operational guidelines:

1. **On-Demand Dispatch Policy & Prefer `ac-hub` MCP Tools**:
   - **On-Demand Trigger**: Handle small edits, quick questions, and local lookups directly in Antigravity. Delegate to Codex / Claude via `ac_dispatch`, `ac_rescue`, `ac_orchestrate`, `ac_review`, or `ac_adversarial_review` when the user asks to delegate/review/orchestrate or when a substantial implementation/bugfix benefits from an independent executor.
   - Always invoke `ac-hub` MCP tools rather than running raw `codex` or `claude` inside the networkless terminal sandbox.
2. **Dual Visual Entrypoints (`AC Monitor` + `AC Terminal`)**:
   - Call `ac_open_panel(cwd=...)` to open/focus **AC Monitor** (sticky glowing progress bar, live commands, syntax-highlighted Diff with inline review comments, official 5h/7d Codex quota ring, mid-turn Steer, and pending approval cards).
   - Call `ac_open_terminal(cwd=...)` whenever the user wants full raw keyboard control in the native `xterm.js` BSP split terminal (**AC Terminal**). Respect manual human takeover (`humanOwned`): never pass `force: true` when a human owns a pane.
3. **Official `codex app-server` Lifecycle, Mid-Turn Steer & Redaction Rule**:
   - Use `ac_dispatch` / `ac_rescue` for Codex (`codex app-server --stdio`) and Claude tasks; use `ac_steer` for mid-turn guidance (`turn/steer`) or continuing a finished thread, and `ac_reply` to answer pending Codex approval/question requests.
   - Route complex tasks dynamically via `ac_orchestrate`: Claude Code excels at broad architecture/multi-file refactors; Codex excels at deep bug hunting, concurrency, algorithmic fixes, and skeptical reviews; high-stakes ambiguous tasks benefit from `dual-worktree-race`.
   - **Per-Task Pinned Skills**: Pass `skills: ["<name>" | "<namespace>/<name>"]` to `ac_dispatch`, `ac_rescue`, `ac_pane_send`, or `ac_orchestrate` to pin immutable snapshots inside `.ac/handoffs/skills/` without mutating global CLI configs.
   - **Anti-Sycophancy Redaction**: When invoking `ac_adversarial_review`, pass ONLY the raw acceptance criteria/spec and real git diff — NEVER pass the implementer's narrative rationale or self-assessment.
4. **Read-Only Review Discipline & Zero-Polling Wait**:
   - Reviews and adversarial reviews MUST stay strictly `read-only`.
   - Never poll `ac_job_status` or `ac_pane_read` in a tight loop; `ac_dispatch` automatically waits synchronously up to 120s and hands off cleanly with a `runId`, while `ac_wait_event` waits reactively on live PTY panes.
5. **Workspace & Command Safety Baseline**:
   - Concurrent write runs in the same Git repo automatically isolate into dirty-carrying, APFS CoW-warmed worktrees (never run `git stash` inside worktrees).
   - Never bypass destructive command guards (`git push --force`, `rm -rf` on root/home/parent, out-of-workspace writes) without explicit user approval.
   - Keep OAuth subscription protection enabled unless the user explicitly chooses API-key billing.
