---
name: ac-orchestrate
description: >-
  Use this skill when the user wants Antigravity to orchestrate a high-autonomy
  3-way Plan -> Impl -> Adversarial Review pipeline across AGY, Claude Code,
  and Codex — including dynamic routing, up to 4 auto-repair rounds, or a
  parallel Dual-Worktree Race.
---

# AC Dynamic 3-Way Orchestration

Use `ac-orchestrate` when AGY should act as the chief orchestrator across **Claude Code** and **Codex**.

## Procedure

1. **Clarify & Spec (Phase 1 — AGY)**:
   - Explore the repository briefly and write crisp acceptance criteria (`spec`).
   - Optionally open the live BSP panel with `ac_open_panel(cwd=...)` so the user can watch or take over live in **AC Workbench** at any time.
2. **Choose Strategy (Dynamic Smart Routing)**:
   - `auto` (default): `ac_orchestrate` inspects the goal and automatically routes:
     - Architecture / multi-file refactors / frontend -> `claude-impl-codex-review`
     - Concurrency / deep bugs / algorithms / perf / backend fixes -> `codex-impl-claude-review`
     - Ambiguous high-stakes designs or explicit comparison -> `dual-worktree-race`
   - Pass `useWorktree: true` if you want the writer isolated from the main working tree while carrying dirty edits.
3. **Execute High-Autonomy Loop (`ac_orchestrate`)**:
   - Runs Writer -> Redacted Read-Only Reviewer -> Automated Repair up to `maxRounds` (default 4, clamped 1..5).
   - Pass `skills: ["..."]` when the implementer should follow pinned Skill snapshot(s) (staged inside the workspace or both race worktrees; never leaked into the Redacted Reviewer prompt).
   - Built-in circuit breakers halt immediately if consecutive rounds report identical critical/high findings or if a writer fails.
   - For long runs, pass `background: true` and track via `ac_job_status` / `ac_job_result`.
4. **Live Pane Alternative (Watch & Takeover Mode)**:
   - If the user wants to watch every keystroke live in the BSP workbench:
     1. Spawn live panes via `ac_pane_spawn`.
     2. Send the spec via `ac_pane_send` (automatically writes `.ac/handoffs/` pointer for long specs).
     3. Wait zero-polling via `ac_wait_event` (wakes on `turn_done`, `waiting_approval`, `human_takeover`, or 25s `stall_watchdog`).
     4. Run `ac_adversarial_review` with the opposite model once the writer finishes.
5. **Finalize (Phase 4 — AGY)**:
   - For `dual-worktree-race`, present both worktree diffs/test summaries and ask (or apply via `ac_worktree_manage(action="apply")`) which candidate to merge, then prune unused worktrees.
   - Summarize final verdict, files changed, and verification evidence.
