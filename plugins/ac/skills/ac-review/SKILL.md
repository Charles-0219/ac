---
name: ac-review
description: >-
  Use this skill when the user asks for a standard read-only Codex code review
  of uncommitted changes, a branch compared against a base branch, or a commit.
---

# AC Standard Code Review (Read-Only)

Runs a clean, read-only Codex code review without modifying workspace files.

## Steps

1. Determine scope:
   - Default: `scope: "uncommitted"` (staged, unstaged, and untracked edits).
   - Branch diff: `scope: "base"`, `base: "<branch>"` (e.g., `main`).
   - Single commit: `scope: "commit"`, `commit: "<sha>"`.
2. Call `ac_review` with the selected scope (pass `background: true` for large multi-file diffs so the user isn't blocked).
3. Present findings clearly grouped by severity, along with any resumable `codex resume <session-id>` command.
4. Never edit files during a review unless the user asks to apply fixes afterward.
