import fs from 'node:fs';
import path from 'node:path';

export function renderTemplate(templateText, vars = {}) {
  let out = String(templateText || '');
  for (const [key, value] of Object.entries(vars)) {
    const token = `{{${key}}}`;
    out = out.split(token).join(String(value ?? ''));
  }
  return out;
}

export function loadPromptFile(promptsDir, filename) {
  const full = path.join(promptsDir, filename);
  return fs.readFileSync(full, 'utf8');
}

const TOP_LEVEL_KEYS = new Set(['verdict', 'summary', 'findings', 'next_steps']);
const FINDING_KEYS = new Set([
  'severity',
  'title',
  'body',
  'file',
  'line_start',
  'line_end',
  'confidence',
  'recommendation',
]);
const VALID_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Strictly validates an object against `schemas/review-output.schema.json`.
 * Returns `{ valid: true }` or `{ valid: false, error: string }`.
 */
export function validateReviewSchema(obj) {
  if (!isPlainObject(obj)) return { valid: false, error: 'Root value must be a JSON object' };
  const keys = Object.keys(obj);
  for (const req of TOP_LEVEL_KEYS) {
    if (!(req in obj)) return { valid: false, error: `Missing required top-level field: ${req}` };
  }
  for (const k of keys) {
    if (!TOP_LEVEL_KEYS.has(k)) return { valid: false, error: `Unexpected top-level field: ${k}` };
  }
  if (obj.verdict !== 'approve' && obj.verdict !== 'needs-attention') {
    return { valid: false, error: `Invalid verdict: ${String(obj.verdict)}` };
  }
  if (typeof obj.summary !== 'string' || obj.summary.trim().length === 0) {
    return { valid: false, error: 'summary must be a non-empty string' };
  }
  if (!Array.isArray(obj.findings)) {
    return { valid: false, error: 'findings must be an array' };
  }
  for (let i = 0; i < obj.findings.length; i += 1) {
    const f = obj.findings[i];
    if (!isPlainObject(f)) return { valid: false, error: `findings[${i}] must be an object` };
    for (const req of FINDING_KEYS) {
      if (!(req in f)) return { valid: false, error: `findings[${i}] missing required field: ${req}` };
    }
    for (const k of Object.keys(f)) {
      if (!FINDING_KEYS.has(k)) return { valid: false, error: `findings[${i}] unexpected field: ${k}` };
    }
    if (typeof f.severity !== 'string' || !VALID_SEVERITIES.has(f.severity)) {
      return { valid: false, error: `findings[${i}].severity invalid: ${String(f.severity)}` };
    }
    if (typeof f.title !== 'string' || f.title.trim().length === 0) {
      return { valid: false, error: `findings[${i}].title must be a non-empty string` };
    }
    if (typeof f.body !== 'string' || f.body.trim().length === 0) {
      return { valid: false, error: `findings[${i}].body must be a non-empty string` };
    }
    if (typeof f.file !== 'string' || f.file.trim().length === 0) {
      return { valid: false, error: `findings[${i}].file must be a non-empty string` };
    }
    if (!Number.isInteger(f.line_start) || f.line_start < 1) {
      return { valid: false, error: `findings[${i}].line_start must be an integer >= 1` };
    }
    if (!Number.isInteger(f.line_end) || f.line_end < f.line_start) {
      return { valid: false, error: `findings[${i}].line_end must be an integer >= line_start` };
    }
    if (typeof f.confidence !== 'number' || Number.isNaN(f.confidence) || f.confidence < 0 || f.confidence > 1) {
      return { valid: false, error: `findings[${i}].confidence must be a number in [0, 1]` };
    }
    if (typeof f.recommendation !== 'string') {
      return { valid: false, error: `findings[${i}].recommendation must be a string` };
    }
  }
  if (!Array.isArray(obj.next_steps)) {
    return { valid: false, error: 'next_steps must be an array' };
  }
  for (let i = 0; i < obj.next_steps.length; i += 1) {
    if (typeof obj.next_steps[i] !== 'string' || obj.next_steps[i].trim().length === 0) {
      return { valid: false, error: `next_steps[${i}] must be a non-empty string` };
    }
  }
  return { valid: true };
}

/**
 * Parses and strictly validates structured adversarial review JSON output against
 * `review-output.schema.json`. Any schema violation yields `parsed: false` and
 * `verdict: 'needs-attention'` so callers fail closed.
 */
export function parseReviewOutput(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return {
      parsed: false,
      schemaError: 'Empty reviewer output',
      verdict: 'needs-attention',
      summary: 'Empty reviewer output.',
      findings: [],
      next_steps: [],
      raw: trimmed,
    };
  }

  let candidate = trimmed;
  // Require any markdown code fence to enclose the ENTIRE response (no mixed prose or arrays!)
  const fullFence = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (fullFence) {
    candidate = fullFence[1].trim();
  }

  try {
    const obj = JSON.parse(candidate);
    const check = validateReviewSchema(obj);
    if (check.valid) {
      return {
        parsed: true,
        verdict: obj.verdict,
        summary: obj.summary,
        findings: obj.findings.map((f) => ({
          severity: f.severity,
          title: f.title,
          body: f.body,
          file: f.file,
          line_start: f.line_start,
          line_end: f.line_end,
          confidence: f.confidence,
          recommendation: f.recommendation,
        })),
        next_steps: [...obj.next_steps],
        raw: trimmed,
      };
    }
    return {
      parsed: false,
      schemaError: check.error,
      verdict: 'needs-attention',
      summary: `Schema validation failed: ${check.error}`,
      findings: [],
      next_steps: [],
      raw: trimmed,
    };
  } catch (err) {
    return {
      parsed: false,
      schemaError: err?.message || 'Invalid JSON',
      verdict: 'needs-attention',
      summary: trimmed.slice(0, 400),
      findings: [],
      next_steps: [],
      raw: trimmed,
    };
  }
}

/**
 * Computes a stable signature set of blocking findings (critical/high) to detect
 * identical repeated findings across consecutive auto-repair rounds (circuit breaker!).
 */
export function blockingFindingSignatures(reviewResult) {
  if (!reviewResult || !Array.isArray(reviewResult.findings)) return [];
  return reviewResult.findings
    .filter((f) => f.severity === 'critical' || f.severity === 'high')
    .map((f) => `${f.file}:${f.line_start}-${f.line_end}:${f.severity}`)
    .sort();
}

export function renderReviewMarkdown(review, { reviewer = 'codex', targetLabel = '', sessionId = '' } = {}) {
  const verdictBadge = review.verdict === 'approve' ? '✅ APPROVE' : '⚠️ NEEDS ATTENTION';
  const lines = [
    `## AC ${reviewer.toUpperCase()} Review — ${verdictBadge}`,
    targetLabel ? `- **Target**: ${targetLabel}` : '',
    sessionId ? `- **Session**: \`${sessionId}\` (\`${reviewer === 'codex' ? `codex resume ${sessionId}` : `claude --resume ${sessionId}`}\`)` : '',
    '',
    `### Summary`,
    review.summary || '(no summary)',
  ].filter((x) => x !== '');

  if (Array.isArray(review.findings) && review.findings.length > 0) {
    lines.push('', `### Findings (${review.findings.length})`);
    for (const f of review.findings) {
      const sev = f.severity.toUpperCase();
      const conf = Math.round((f.confidence || 0) * 100);
      lines.push(
        `- **[${sev} · ${conf}%]** \`${f.file}:${f.line_start}-${f.line_end}\` — **${f.title}**`,
        `  - ${f.body}`,
        f.recommendation ? `  - **Recommendation**: ${f.recommendation}` : '',
      );
    }
  } else if (review.parsed) {
    lines.push('', 'No material findings reported.');
  }

  if (Array.isArray(review.next_steps) && review.next_steps.length > 0) {
    lines.push('', '### Next Steps');
    for (const step of review.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  return lines.filter((x) => x !== undefined).join('\n');
}
