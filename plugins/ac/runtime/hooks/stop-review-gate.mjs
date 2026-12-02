#!/usr/bin/env node
/**
 * Antigravity Stop Review Gate Hook for AC (opt-in; DISABLED by default).
 *
 * 5-Layer Loop & Quota Protection:
 *  1. Recursion sentinel: immediately allow if AC_MANAGED=1 or AC_HOOK_DEPTH>=1
 *  2. Workspace opt-in gate: immediately allow unless reviewGateEnabled === true
 *  3. Continuation guard: immediately allow if input.continuationActive === true
 *  4. Termination guard: immediately allow unless terminationReason === "NO_TOOL_CALL"
 *  5. Git fingerprint deduplication: immediately allow if workspace clean or identical to lastReviewedFingerprint
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectReviewContext, computeWorkspaceFingerprint } from '../lib/git.mjs';
import { loadPromptFile, renderTemplate } from '../lib/prompts.mjs';
import { runCodexExec } from '../lib/runners.mjs';
import { loadWorkspaceConfig, resolveDataDir, saveWorkspaceConfig } from '../lib/state.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROMPTS_DIR = path.resolve(__dirname, '../../prompts');

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export async function evaluateStopHook(input, { dataDir = resolveDataDir(), runReviewer } = {}) {
  // Guard 1: Recursion sentinel
  if (process.env.AC_MANAGED === '1' || Number(process.env.AC_HOOK_DEPTH || 0) >= 1) {
    return {};
  }

  const cwd = input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : '') || process.cwd();
  const config = loadWorkspaceConfig(cwd, dataDir);

  // Guard 2: Disabled by default unless explicitly opted in
  if (!config.reviewGateEnabled) {
    return {};
  }

  // Guard 3: Never loop after a Stop hook continuation
  if (input.continuationActive === true) {
    return {};
  }

  // Guard 4: Only gate normal turn completions
  if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
    return {};
  }

  // Guard 5: Skip clean repos and unchanged diffs (zero Codex quota burned!)
  const fingerprint = computeWorkspaceFingerprint(cwd);
  if (fingerprint === 'non-git' || fingerprint === 'clean' || fingerprint === config.lastReviewedFingerprint) {
    return {};
  }

  const diffCtx = collectReviewContext(cwd, { scope: 'uncommitted' });
  if (diffCtx.empty) {
    return {};
  }

  const template = loadPromptFile(PROMPTS_DIR, 'stop-review-gate.md');
  const prompt = renderTemplate(template, {
    TURN_CONTEXT: input.lastUserInput ? `Last user request: ${String(input.lastUserInput).slice(0, 600)}` : '(No user input summary)',
    REVIEW_INPUT: `Changed files: ${diffCtx.changedFiles.join(', ')}\n\n${diffCtx.diff}`,
  });

  const reviewerFn =
    runReviewer ||
    ((p) =>
      runCodexExec({
        cwd,
        prompt: p,
        sandbox: 'read-only',
        oauthProtected: config.oauthProtected,
        role: 'reviewer',
        timeoutMs: 300_000,
      }));

  const res = await reviewerFn(prompt);
  saveWorkspaceConfig(cwd, { lastReviewedFingerprint: fingerprint }, dataDir);

  const firstLine = String(res?.output || '')
    .trim()
    .split(/\r?\n/)[0]
    ?.trim() || '';

  if (/^BLOCK:/i.test(firstLine)) {
    return {
      decision: 'continue',
      reason: `[AC Stop Review Gate] Codex found blocking issues before stopping:\n${res.output.trim()}`,
    };
  }

  return {};
}

async function main() {
  const input = readStdinJson();
  const out = await evaluateStopHook(input);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().catch(() => {
    process.stdout.write('{}\n');
  });
}
