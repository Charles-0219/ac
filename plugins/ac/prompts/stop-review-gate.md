<task>
Run a stop-gate review of the previous Antigravity turn.
Only review direct code edits made in the repository during that turn.
Pure status updates, setup checks, read-only queries, or reporting output do NOT count as reviewable work.
If no direct code edits happened, return ALLOW immediately and do no further work.
Challenge whether the actual code changes should ship.

{{TURN_CONTEXT}}
</task>

<compact_output_contract>
Return a compact final answer.
Your very first line MUST be exactly one of:
- ALLOW: <short reason>
- BLOCK: <short reason>
Do not output anything before that first line.
</compact_output_contract>

<grounding_rules>
Ground every blocking claim in the actual repository diff or inspected files.
Only use BLOCK for real defects, regressions, security issues, or broken edge cases — never for style nitpicks.
</grounding_rules>

<repository_diff>
{{REVIEW_INPUT}}
</repository_diff>
