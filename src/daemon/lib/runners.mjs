import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAgentSpawnEnv,
  checkCommandSafety,
  findBinary,
  resolveModelAlias,
} from './env-auth.mjs';
import { collectReviewContext } from './git.mjs';
import { loadPromptFile, parseReviewOutput, renderTemplate } from './prompts.mjs';

function runProcess(cmd, args, { cwd, env, unsetEnv = [], stdinText = '', timeoutMs = 600_000, onStdoutLine, onStderrLine } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const k of unsetEnv) delete childEnv[k];

    const child = spawn(cmd, args, {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';
    let timedOut = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGTERM');
          } catch {}
          setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
          }, 2000).unref();
        }, timeoutMs)
      : null;
    if (timer?.unref) timer.unref();

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (onStdoutLine) {
        outBuf += text;
        let idx;
        while ((idx = outBuf.indexOf('\n')) !== -1) {
          onStdoutLine(outBuf.slice(0, idx));
          outBuf = outBuf.slice(idx + 1);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (onStderrLine) {
        errBuf += text;
        let idx;
        while ((idx = errBuf.indexOf('\n')) !== -1) {
          onStderrLine(errBuf.slice(0, idx));
          errBuf = errBuf.slice(idx + 1);
        }
      }
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (outBuf && onStdoutLine) onStdoutLine(outBuf);
      if (errBuf && onStderrLine) onStderrLine(errBuf);
      resolve({ code: code ?? (timedOut ? 124 : 1), signal, stdout, stderr, timedOut });
    });

    if (stdinText) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

/**
 * Extracts session/thread ID and final assistant message from Codex `--json` JSONL output.
 */
export function parseCodexJsonl(stdout) {
  let sessionId = '';
  const assistantMessages = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.thread_id && !sessionId) sessionId = String(ev.thread_id);
      if (ev.session_id && !sessionId) sessionId = String(ev.session_id);
      if (ev.type === 'thread.started' && ev.thread_id) sessionId = String(ev.thread_id);
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item?.text) {
        assistantMessages.push(String(ev.item.text));
      } else if (ev.type === 'agent_message' && ev.text) {
        assistantMessages.push(String(ev.text));
      } else if (ev.message && typeof ev.message === 'string' && ev.type === 'final') {
        assistantMessages.push(ev.message);
      }
    } catch {
      // ignore non-json lines
    }
  }
  return {
    sessionId,
    finalText: assistantMessages.length > 0 ? assistantMessages[assistantMessages.length - 1] : '',
  };
}

/**
 * Extracts session_id and final text from Claude `-p --output-format json` output.
 */
export function parseClaudeJsonOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return { sessionId: '', finalText: '' };
  const extractUsage = (obj) => {
    const u = obj?.usage && typeof obj.usage === 'object' ? obj.usage : null;
    const modelUsage = obj?.modelUsage && typeof obj.modelUsage === 'object' ? obj.modelUsage : null;
    const modelKeys = modelUsage ? Object.keys(modelUsage).filter(Boolean) : [];
    const model = String(obj?.model || modelKeys[0] || '');
    const contextWindow = Number(modelUsage?.[model]?.contextWindow || 0);
    if (!u && !modelUsage) return { model, tokenUsage: null };
    const inputTokens = Number(u?.input_tokens || 0);
    const cacheRead = Number(u?.cache_read_input_tokens || 0);
    const cacheCreate = Number(u?.cache_creation_input_tokens || 0);
    const outputTokens = Number(u?.output_tokens || 0);
    const totalInput = inputTokens + cacheRead + cacheCreate;
    const totalTokens = totalInput + outputTokens;
    return {
      model,
      tokenUsage: totalTokens > 0
        ? {
            modelContextWindow: contextWindow || 200000,
            inputTokens: totalInput,
            lastInputTokens: totalInput,
            cachedInputTokens: cacheRead,
            outputTokens,
            totalTokens,
            cacheHitRate: totalInput > 0 ? Number((cacheRead / totalInput).toFixed(3)) : null,
          }
        : null,
    };
  };
  try {
    const obj = JSON.parse(trimmed);
    const { model, tokenUsage } = extractUsage(obj);
    return {
      sessionId: String(obj.session_id || obj.sessionId || ''),
      finalText: String(obj.result || obj.text || obj.content || ''),
      costUsd: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
      model,
      tokenUsage,
      isError: Boolean(obj.is_error),
    };
  } catch {
    // Try JSONL fallback
    let sessionId = '';
    let finalText = '';
    let costUsd;
    let model = '';
    let tokenUsage = null;
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.trim().startsWith('{')) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.session_id) sessionId = String(ev.session_id);
        if (ev.result) finalText = String(ev.result);
        if (typeof ev.total_cost_usd === 'number') costUsd = ev.total_cost_usd;
        const parsed = extractUsage(ev);
        if (parsed.model) model = parsed.model;
        if (parsed.tokenUsage) tokenUsage = parsed.tokenUsage;
      } catch {
        // ignore
      }
    }
    return { sessionId, finalText: finalText || trimmed, costUsd, model, tokenUsage };
  }
}

export async function runCodexExec({
  cwd,
  prompt,
  sandbox = 'workspace-write',
  model = '',
  effort = '',
  resumeSessionId = '',
  resumeLast = false,
  worktree = false,
  outputSchemaPath = '',
  oauthProtected = true,
  role = 'writer',
  approveForMe = false,
  timeoutMs = 600_000,
  onProgress,
}) {
  const codexBin = findBinary('codex', 'AC_CODEX_BIN');
  if (!codexBin) {
    throw new Error('Codex CLI (`codex`) not found on PATH. Install with `npm install -g @openai/codex` or set AC_CODEX_BIN.');
  }

  const safety = checkCommandSafety(prompt, { cwd, isIsolatedWorktree: worktree });
  if (!safety.safe) {
    throw new Error(`Safety guard blocked Codex task: ${safety.reason}`);
  }

  const resolvedModel = resolveModelAlias(model);
  const tmpOut = path.join(os.tmpdir(), `ac-codex-last-${process.pid}-${Date.now()}.txt`);
  const args = ['exec'];

  if (resumeSessionId || resumeLast) {
    args.push('resume');
    if (resumeLast && !resumeSessionId) args.push('--last');
  } else {
    args.push('-C', path.resolve(cwd));
    if (approveForMe && sandbox === 'workspace-write') {
      // `--approve-for-me` implies workspace-write and conflicts with `-s`/`--sandbox` in Codex CLI >=0.173
      args.push('--approve-for-me');
    } else {
      args.push('-s', sandbox);
    }
  }

  if (worktree) args.push('--worktree');
  if (resolvedModel) args.push('-m', resolvedModel);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  if (outputSchemaPath && fs.existsSync(outputSchemaPath)) {
    args.push('--output-schema', outputSchemaPath);
  }
  args.push('--json', '-o', tmpOut);

  if (resumeSessionId) {
    args.push(resumeSessionId, '-');
  } else {
    args.push('-');
  }

  const { env, unsetEnv } = buildAgentSpawnEnv({
    agent: 'codex',
    role,
    oauthProtected,
  });

  const res = await runProcess(codexBin, args, {
    cwd: path.resolve(cwd),
    env,
    unsetEnv,
    stdinText: prompt,
    timeoutMs,
    onStdoutLine: onProgress,
  });

  let lastMsg = '';
  try {
    if (fs.existsSync(tmpOut)) {
      lastMsg = fs.readFileSync(tmpOut, 'utf8').trim();
    }
  } finally {
    try {
      fs.rmSync(tmpOut, { force: true });
    } catch {}
  }

  const parsed = parseCodexJsonl(res.stdout);
  const output = lastMsg || parsed.finalText || res.stdout.trim();

  return {
    agent: 'codex',
    ok: res.code === 0,
    exitCode: res.code,
    timedOut: res.timedOut,
    sessionId: parsed.sessionId,
    output,
    stderr: res.stderr.trim(),
  };
}

export async function runCodexReview({
  cwd,
  scope = 'uncommitted',
  base = '',
  commit = '',
  model = '',
  effort = '',
  oauthProtected = true,
  timeoutMs = 600_000,
  onProgress,
}) {
  const codexBin = findBinary('codex', 'AC_CODEX_BIN');
  if (!codexBin) {
    throw new Error('Codex CLI (`codex`) not found on PATH.');
  }
  const tmpOut = path.join(os.tmpdir(), `ac-codex-review-${process.pid}-${Date.now()}.txt`);
  const args = ['exec', 'review'];
  if (scope === 'commit' && commit) args.push('--commit', commit);
  else if (scope === 'base' || base) args.push('--base', base || 'main');
  else args.push('--uncommitted');

  const resolvedModel = resolveModelAlias(model);
  if (resolvedModel) args.push('-m', resolvedModel);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  args.push('--json', '-o', tmpOut);

  const { env, unsetEnv } = buildAgentSpawnEnv({
    agent: 'codex',
    role: 'reviewer',
    oauthProtected,
  });

  const res = await runProcess(codexBin, args, {
    cwd: path.resolve(cwd),
    env,
    unsetEnv,
    timeoutMs,
    onStdoutLine: onProgress,
  });

  let lastMsg = '';
  try {
    if (fs.existsSync(tmpOut)) lastMsg = fs.readFileSync(tmpOut, 'utf8').trim();
  } finally {
    try {
      fs.rmSync(tmpOut, { force: true });
    } catch {}
  }

  const parsed = parseCodexJsonl(res.stdout);
  return {
    agent: 'codex',
    ok: res.code === 0,
    exitCode: res.code,
    timedOut: res.timedOut,
    sessionId: parsed.sessionId,
    output: lastMsg || parsed.finalText || res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
}

export async function runClaudeHeadless({
  cwd,
  prompt,
  role = 'writer',
  permissionMode = 'acceptEdits',
  model = '',
  resumeSessionId = '',
  oauthProtected = true,
  timeoutMs = 600_000,
  onProgress,
}) {
  const claudeBin = findBinary('claude', 'AC_CLAUDE_BIN');
  if (!claudeBin) {
    throw new Error('Claude Code CLI (`claude`) not found on PATH.');
  }

  const safety = checkCommandSafety(prompt, { cwd });
  if (!safety.safe) {
    throw new Error(`Safety guard blocked Claude task: ${safety.reason}`);
  }

  const args = ['-p', '--output-format', 'json'];
  if (role === 'reviewer') {
    args.push('--permission-mode', 'dontAsk');
    args.push('--allowedTools', 'Read,Glob,Grep');
    args.push('--disallowedTools', 'Edit,Write,NotebookEdit');
  } else {
    args.push('--permission-mode', permissionMode || 'acceptEdits');
  }

  if (model) args.push('--model', model);
  if (resumeSessionId) args.push('--resume', resumeSessionId);

  const { env, unsetEnv } = buildAgentSpawnEnv({
    agent: 'claude',
    role,
    oauthProtected,
  });

  const res = await runProcess(claudeBin, args, {
    cwd: path.resolve(cwd),
    env,
    unsetEnv,
    stdinText: prompt,
    timeoutMs,
    onStdoutLine: onProgress,
  });

  const parsed = parseClaudeJsonOutput(res.stdout);
  return {
    agent: 'claude',
    ok: res.code === 0 && !parsed.isError,
    exitCode: res.code,
    timedOut: res.timedOut,
    sessionId: parsed.sessionId,
    output: parsed.finalText || res.stdout.trim(),
    costUsd: parsed.costUsd,
    model: parsed.model || model || '',
    tokenUsage: parsed.tokenUsage || null,
    stderr: res.stderr.trim(),
  };
}

/**
 * Runs a strict, read-only, Redacted Adversarial Review using either Codex (default)
 * or Claude Code, enforcing review-output.schema.json.
 */
export async function runAdversarialReview({
  cwd,
  reviewer = 'codex',
  scope = 'uncommitted',
  base = '',
  commit = '',
  focus = '',
  specContext = '',
  model = '',
  effort = '',
  oauthProtected = true,
  promptsDir,
  schemasDir,
  timeoutMs = 600_000,
  onProgress,
}) {
  const ctx = collectReviewContext(cwd, { scope, base, commit });
  if (ctx.empty) {
    return {
      ok: true,
      reviewer,
      targetLabel: ctx.targetLabel,
      sessionId: '',
      review: {
        parsed: true,
        verdict: 'approve',
        summary: 'No changes detected in the selected review scope.',
        findings: [],
        next_steps: [],
        raw: '',
      },
    };
  }

  const template = loadPromptFile(promptsDir, 'adversarial-review.md');
  const reviewInput = [
    `Repository: ${ctx.repoRoot}`,
    `Branch: ${ctx.branch}`,
    `Changed files (${ctx.changedFiles.length}):`,
    ...ctx.changedFiles.map((f) => `- ${f}`),
    '',
    'Diff Stat:',
    ctx.stat || '(none)',
    '',
    'Unified Diff:',
    ctx.diff,
  ].join('\n');

  const renderedPrompt = renderTemplate(template, {
    TARGET_LABEL: ctx.targetLabel,
    USER_FOCUS: focus || 'General high-impact bugs, security/auth, race conditions, data loss, and rollback hazards.',
    SPEC_CONTEXT: specContext || '(No separate spec provided; evaluate directly against repository invariants and diff.)',
    REVIEW_INPUT: reviewInput,
  });

  const schemaPath = path.join(schemasDir, 'review-output.schema.json');

  let rawResult;
  if (reviewer === 'claude') {
    const schemaJson = fs.readFileSync(schemaPath, 'utf8');
    const claudePrompt = `${renderedPrompt}\n\n<json_schema>\n${schemaJson}\n</json_schema>\nReturn ONLY valid JSON conforming strictly to the schema above.`;
    rawResult = await runClaudeHeadless({
      cwd,
      prompt: claudePrompt,
      role: 'reviewer',
      model,
      oauthProtected,
      timeoutMs,
      onProgress,
    });
  } else {
    rawResult = await runCodexExec({
      cwd,
      prompt: renderedPrompt,
      sandbox: 'read-only',
      model,
      effort,
      outputSchemaPath: schemaPath,
      oauthProtected,
      role: 'reviewer',
      timeoutMs,
      onProgress,
    });
  }

  const review = parseReviewOutput(rawResult.output);
  return {
    ok: rawResult.ok,
    exitCode: rawResult.exitCode,
    reviewer,
    targetLabel: ctx.targetLabel,
    changedFiles: ctx.changedFiles,
    sessionId: rawResult.sessionId || '',
    stderr: rawResult.stderr || '',
    review,
  };
}
