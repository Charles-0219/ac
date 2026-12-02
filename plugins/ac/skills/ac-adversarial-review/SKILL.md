---
name: ac-adversarial-review
description: >-
  Use this skill when the user wants a skeptical, steerable, read-only
  adversarial review that challenges design assumptions, security, concurrency,
  data loss, and rollback risks before shipping.
---

# AC Adversarial Review (Redacted, Read-Only)

Pressure-tests changes with strict structured findings (`verdict: approve | needs-attention`).

## Steps

1. Pick an **independent reviewer**:
   - Default: `reviewer: "codex"`.
   - If Codex authored the changes, set `reviewer: "claude"` for genuine cross-model skepticism.
2. Apply the **Redaction Rule**:
   - Pass only raw requirements/acceptance criteria in `specContext` (if any) and the user's risk area in `focus` (e.g., `"auth, race conditions, rollback"`).
   - NEVER pass the implementer's narrative explanations or self-justification.
3. Call `ac_adversarial_review` (`scope`, `base`/`commit`, `focus`, `reviewer`, optional `background: true`).
4. Surface the exact `verdict`, `file:line_start-line_end`, confidence scores, and recommended mitigations directly to the user.
