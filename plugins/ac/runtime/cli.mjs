#!/usr/bin/env node
/**
 * AC CLI & Background Worker Entrypoint.
 * Supports: setup, review, adversarial-review, rescue, orchestrate, status, result, cancel, worker.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectEnvironment } from './lib/env-auth.mjs';
import {
  cancelJob,
  getJob,
  listJobs,
  readJobResult,
  updateJobRecord,
  writeJobResult,
} from './lib/jobs.mjs';
import { runAutoOrchestration } from './lib/orchestrator.mjs';
import { renderReviewMarkdown } from './lib/prompts.mjs';
import {
  runAdversarialReview,
  runClaudeHeadless,
  runCodexExec,
  runCodexReview,
} from './lib/runners.mjs';
import { attachPinnedSkillsToPrompt } from './lib/skills.mjs';
import {
  loadWorkspaceConfig,
  resolveDataDir,
  saveWorkspaceConfig,
} from './lib/state.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const PROMPTS_DIR = path.join(PLUGIN_ROOT, 'prompts');
const SCHEMAS_DIR = path.join(PLUGIN_ROOT, 'schemas');

function parseCliArgs(argv) {
  const cmd = argv[0] || 'setup';
  const flags = {};
  const positional = [];
  for (let i = 1; i < argv.length; i += 1) {
    const cur = argv[i];
    if (cur.startsWith('--')) {
      const eq = cur.indexOf('=');
      if (eq !== -1) {
        flags[cur.slice(2, eq)] = cur.slice(eq + 1);
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        flags[cur.slice(2)] = argv[i + 1];
        i += 1;
      } else {
        flags[cur.slice(2)] = true;
      }
    } else {
      positional.push(cur);
    }
  }
  return { cmd, flags, positional };
}

async function runWorker(cwd, jobId, dataDir) {
  const job = getJob(cwd, jobId, dataDir);
  if (!job) throw new Error(`Job not found: ${jobId}`);
  const logStream = fs.createWriteStream(job.logPath, { flags: 'a' });
  const logLine = (line) => logStream.write(`[${new Date().toISOString()}] ${line}\n`);

  updateJobRecord(cwd, jobId, { status: 'running', pid: process.pid }, dataDir);
  logLine(`Starting ${job.kind} (${job.agent}) in ${cwd}`);

  const wsCfg = loadWorkspaceConfig(cwd, dataDir);
  const p = job.params || {};

  try {
    let resultPayload;
    let sessionId = '';
    let ok = true;
    let exitCode = 0;

    if (job.kind === 'review') {
      const out = await runCodexReview({
        cwd,
        scope: p.scope || 'uncommitted',
        base: p.base || '',
        commit: p.commit || '',
        model: p.model || '',
        effort: p.effort || '',
        oauthProtected: wsCfg.oauthProtected,
        onProgress: logLine,
      });
      resultPayload = { ...out, markdown: out.output };
      sessionId = out.sessionId || '';
      ok = out.ok;
      exitCode = out.exitCode;
    } else if (job.kind === 'adversarial-review') {
      const out = await runAdversarialReview({
        cwd,
        reviewer: p.reviewer || 'codex',
        scope: p.scope || 'uncommitted',
        base: p.base || '',
        commit: p.commit || '',
        focus: p.focus || '',
        specContext: p.specContext || '',
        model: p.model || '',
        effort: p.effort || '',
        oauthProtected: wsCfg.oauthProtected,
        promptsDir: PROMPTS_DIR,
        schemasDir: SCHEMAS_DIR,
        onProgress: logLine,
      });
      resultPayload = {
        ...out,
        markdown: renderReviewMarkdown(out.review, {
          reviewer: out.reviewer,
          targetLabel: out.targetLabel,
          sessionId: out.sessionId,
        }),
      };
      sessionId = out.sessionId || '';
      ok = out.ok;
      exitCode = out.exitCode ?? 0;
    } else if (job.kind === 'rescue') {
      const attached = attachPinnedSkillsToPrompt(cwd, p.task, Array.isArray(p.skills) ? p.skills : [], {
        inlineSkillBody: Boolean(p.worktree),
      });
      if (attached.pinnedSkills.length > 0) {
        logLine(`Pinned skills: ${attached.pinnedSkills.map((s) => `${s.qualifiedName}@${s.hash}`).join(', ')}`);
      }
      if (job.agent === 'claude') {
        const out = await runClaudeHeadless({
          cwd,
          prompt: attached.prompt,
          role: p.sandbox === 'read-only' ? 'reviewer' : 'writer',
          model: p.model || '',
          resumeSessionId: p.fresh ? '' : p.sessionId || (p.resume ? wsCfg.lastClaudeSessionId : ''),
          oauthProtected: wsCfg.oauthProtected,
          onProgress: logLine,
        });
        resultPayload = { ...out, pinnedSkills: attached.pinnedSkills, markdown: out.output };
        sessionId = out.sessionId || '';
        ok = out.ok;
        exitCode = out.exitCode;
      } else {
        const out = await runCodexExec({
          cwd,
          prompt: attached.prompt,
          sandbox: p.sandbox || 'workspace-write',
          approveForMe: p.sandbox !== 'read-only',
          model: p.model || '',
          effort: p.effort || '',
          resumeSessionId: p.fresh ? '' : p.sessionId || '',
          resumeLast: Boolean(!p.fresh && p.resume && !p.sessionId),
          worktree: Boolean(p.worktree),
          oauthProtected: wsCfg.oauthProtected,
          role: p.sandbox === 'read-only' ? 'reviewer' : 'writer',
          onProgress: logLine,
        });
        resultPayload = { ...out, pinnedSkills: attached.pinnedSkills, markdown: out.output };
        sessionId = out.sessionId || '';
        ok = out.ok;
        exitCode = out.exitCode;
      }
    } else if (job.kind === 'orchestrate') {
      const out = await runAutoOrchestration({
        cwd,
        goal: p.goal,
        spec: p.spec || '',
        strategy: p.strategy || '',
        maxRounds: p.maxRounds,
        focus: p.focus || '',
        model: p.model || '',
        effort: p.effort || '',
        useWorktree: Boolean(p.useWorktree),
        skills: Array.isArray(p.skills) ? p.skills : [],
        promptsDir: PROMPTS_DIR,
        schemasDir: SCHEMAS_DIR,
        dataDir,
        onStageChange: (ev) => logLine(`Stage: ${ev.phase} (round ${ev.round})`),
      });
      resultPayload = { ...out, markdown: JSON.stringify(out.state, null, 2) };
      ok = out.status === 'completed';
    } else {
      throw new Error(`Unsupported job kind: ${job.kind}`);
    }

    writeJobResult(cwd, jobId, resultPayload, { status: ok ? 'completed' : 'failed', sessionId, exitCode }, dataDir);
    logLine(`Finished with status=${ok ? 'completed' : 'failed'}`);
  } catch (err) {
    logLine(`Fatal error: ${err?.message || String(err)}`);
    writeJobResult(cwd, jobId, { error: err?.message || String(err) }, { status: 'failed', exitCode: 1, error: err?.message || String(err) }, dataDir);
    process.exitCode = 1;
  } finally {
    logStream.end();
  }
}

async function main() {
  const { cmd, flags, positional } = parseCliArgs(process.argv.slice(2));
  const cwd = path.resolve(flags.cwd || process.cwd());
  const dataDir = resolveDataDir(flags['data-dir'] || '');

  if (cmd === 'worker') {
    await runWorker(cwd, flags['job-id'], dataDir);
    return;
  }

  if (cmd === 'setup') {
    if (flags['enable-review-gate']) saveWorkspaceConfig(cwd, { reviewGateEnabled: true }, dataDir);
    if (flags['disable-review-gate']) saveWorkspaceConfig(cwd, { reviewGateEnabled: false }, dataDir);
    const out = { ok: true, cwd, env: detectEnvironment(), config: loadWorkspaceConfig(cwd, dataDir) };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === 'status') {
    console.log(JSON.stringify({ ok: true, jobs: listJobs(cwd, { limit: 20 }, dataDir) }, null, 2));
    return;
  }

  if (cmd === 'result') {
    console.log(JSON.stringify(readJobResult(cwd, positional[0] || flags['job-id'] || '', dataDir), null, 2));
    return;
  }

  if (cmd === 'cancel') {
    console.log(JSON.stringify(cancelJob(cwd, positional[0] || flags['job-id'] || '', dataDir), null, 2));
    return;
  }

  console.error(`Unknown AC CLI command: ${cmd}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
