#!/usr/bin/env node
/**
 * Antigravity SessionStart Lifecycle Hook for AC.
 * Fast (<5s), read-only diagnostics + stale job reconciliation.
 * Emits empty `{}` unless review gate is active or running/unread jobs exist.
 */

import fs from 'node:fs';
import { listJobs } from '../lib/jobs.mjs';
import { loadWorkspaceConfig, resolveDataDir } from '../lib/state.mjs';

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function main() {
  const input = readStdinJson();
  const cwd = input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : '') || process.cwd();
  const dataDir = resolveDataDir();
  const config = loadWorkspaceConfig(cwd, dataDir);
  const jobs = listJobs(cwd, { limit: 10 }, dataDir);
  const runningJobs = jobs.filter((j) => j.status === 'running' || j.status === 'queued');

  const notices = [];
  if (config.reviewGateEnabled) {
    notices.push(`AC Stop Review Gate is ENABLED for this workspace (disable anytime via ac_setup).`);
  }
  if (runningJobs.length > 0) {
    notices.push(
      `AC has ${runningJobs.length} active background job(s): ${runningJobs.map((j) => `${j.jobId} (${j.agent}/${j.kind})`).join(', ')}.`,
    );
  }

  if (notices.length === 0) {
    process.stdout.write('{}\n');
    return;
  }

  process.stdout.write(
    `${JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[AC Session Status] ${notices.join(' ')}`,
          },
        },
      ],
    })}\n`,
  );
}

try {
  main();
} catch {
  process.stdout.write('{}\n');
}
