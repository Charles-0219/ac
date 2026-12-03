---
name: ac-rescue
description: >-
  Use this skill when Antigravity is stuck, needs a second root-cause
  diagnosis, or should delegate a hard bug fix, refactor, or bounded task to
  Codex or Claude Code with resume, worktree, model, and effort controls.
---

# AC Task Delegation & Rescue

Hands a focused investigation or implementation task to **Codex** (default) or **Claude Code**.

## Steps

1. Decide target engine (`agent: "codex"` or `"claude"`), sandbox (`"workspace-write"` default for fixes, `"read-only"` for diagnosis/research), and whether to isolate edits (`worktree: true`).
2. Handle continuation flags cleanly:
   - Continuing prior work -> `resume: true` (or explicit `sessionId`).
   - Fresh unrelated task -> `fresh: true`.
3. Honor model/effort overrides (`spark` maps to `gpt-5.3-codex-spark`) and optional `skills: ["..."]` pinned Skill snapshots; leave model/effort unset to inherit local CLI defaults.
4. For open-ended or long tasks, pass `background: true` and give the user the `jobId` + `ac_job_status` / `ac_job_result` instructions.
5. Call `ac_rescue` and return its findings, changed files, and `codex resume <id>` / `claude --resume <id>` handle cleanly.
