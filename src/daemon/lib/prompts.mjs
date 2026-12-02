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

/**
 * Parses and normalizes structured adversarial review JSON output.
 */
export function parseReviewOutput(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return {
      parsed: false,
      verdict: 'needs-attention',
      summary: 'Empty reviewer output.',
      findings: [],
      next_steps: [],
      raw: trimmed,
    };
  }

  let candidate = trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidate = fenced[1].trim();

  // Extract outermost JSON object if extra prose surrounds it
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidate = candidate.slice(firstBrace, lastBrace + 1);
  }

  try {
    const obj = JSON.parse(candidate);
    if (obj && (obj.verdict === 'approve' || obj.verdict === 'needs-attention') && Array.isArray(obj.findings)) {
      return {
        parsed: true,
        verdict: obj.verdict,
        summary: String(obj.summary || ''),
        findings: obj.findings.map((f) => ({
          severity: String(f.severity || 'medium').toLowerCase(),
          title: String(f.title || ''),
          body: String(f.body || ''),
          file: String(f.file || ''),
          line_start: Number(f.line_start) || 1,
          line_end: Number(f.line_end) || Number(f.line_start) || 1,
          confidence: typeof f.confidence === 'number' ? f.confidence : 0.5,
          recommendation: String(f.recommendation || ''),
        })),
        next_steps: Array.isArray(obj.next_steps) ? obj.next_steps.map(String) : [],
        raw: trimmed,
      };
    }
  } catch {
    // Fallback below
  }

  return {
    parsed: false,
    verdict: /\bapprove\b/i.test(trimmed) && !/\bneeds-attention\b/i.test(trimmed) ? 'approve' : 'needs-attention',
    summary: trimmed.slice(0, 400),
    findings: [],
    next_steps: [],
    raw: trimmed,
  };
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
