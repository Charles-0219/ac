---
name: ac-jobs
description: >-
  Use this skill when the user wants to check status, fetch final results,
  cancel a running background AC job, or resume a previous Codex or Claude Code
  session.
---

# AC Background Jobs & Session Management

Manages asynchronous AC reviews, rescues, and multi-round orchestrations persisted under `${PLUGIN_DATA}`.

## Operations

- **Check status**: Call `ac_job_status` (optionally with `jobId`) to list running and recent jobs plus active `.ac/tasks/` orchestrations.
- **Fetch final output**: Call `ac_job_result` (optionally with `jobId`; defaults to latest job) to retrieve the rendered report, structured findings, and `codex resume` / `claude --resume` command.
- **Cancel active job**: Call `ac_job_cancel` (optionally with `jobId`; defaults to latest running job) to gracefully terminate (`SIGTERM` -> `SIGKILL`) the background worker.
- **Worktree lifecycle**: Use `ac_worktree_manage` (`list` | `create` | `apply` | `prune`) to inspect, merge, or clean up isolated Git worktrees created by parallel jobs.
