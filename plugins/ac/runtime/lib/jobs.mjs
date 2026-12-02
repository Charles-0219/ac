import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, getJobsDir, readJsonSafe, resolveDataDir } from './state.mjs';

export function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createJobRecord(cwd, { kind, agent = 'codex', summary = '', params = {} }, dataDir = resolveDataDir()) {
  const dir = getJobsDir(cwd, dataDir);
  const jobId = `ac-${kind.replace(/[^a-z0-9]/gi, '').slice(0, 6)}-${crypto.randomBytes(3).toString('hex')}`;
  const jobPath = path.join(dir, `${jobId}.json`);
  const logPath = path.join(dir, `${jobId}.log`);
  const resultPath = path.join(dir, `${jobId}.result.json`);
  const record = {
    jobId,
    kind,
    agent,
    cwd: path.resolve(cwd),
    summary,
    params,
    status: 'queued',
    pid: null,
    sessionId: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    error: null,
    logPath,
    resultPath,
  };
  atomicWriteJson(jobPath, record, 0o600);
  return record;
}

export function getJobPath(cwd, jobId, dataDir = resolveDataDir()) {
  return path.join(getJobsDir(cwd, dataDir), `${jobId}.json`);
}

export function updateJobRecord(cwd, jobId, patch, dataDir = resolveDataDir()) {
  const jobPath = getJobPath(cwd, jobId, dataDir);
  const cur = readJsonSafe(jobPath, null);
  if (!cur) return null;
  const next = {
    ...cur,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(jobPath, next, 0o600);
  return next;
}

export function reconcileJobLiveness(cwd, job, dataDir = resolveDataDir()) {
  if (!job) return null;
  if (job.status === 'running' && job.pid && !isProcessAlive(job.pid)) {
    return updateJobRecord(
      cwd,
      job.jobId,
      {
        status: 'failed',
        error: job.error || 'Background worker process exited unexpectedly.',
        endedAt: new Date().toISOString(),
      },
      dataDir,
    );
  }
  return job;
}

export function getJob(cwd, jobId, dataDir = resolveDataDir()) {
  const raw = readJsonSafe(getJobPath(cwd, jobId, dataDir), null);
  return reconcileJobLiveness(cwd, raw, dataDir);
}

export function listJobs(cwd, { limit = 20 } = {}, dataDir = resolveDataDir()) {
  const dir = getJobsDir(cwd, dataDir);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.result.json'));
  } catch {
    return [];
  }
  const jobs = [];
  for (const file of files) {
    const raw = readJsonSafe(path.join(dir, file), null);
    if (!raw || !raw.jobId) continue;
    jobs.push(reconcileJobLiveness(cwd, raw, dataDir));
  }
  return jobs
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, limit);
}

export function readJobResult(cwd, jobId, dataDir = resolveDataDir()) {
  const job = jobId ? getJob(cwd, jobId, dataDir) : listJobs(cwd, { limit: 1 }, dataDir)[0];
  if (!job) return null;
  const result = readJsonSafe(job.resultPath, null);
  let logTail = '';
  try {
    if (fs.existsSync(job.logPath)) {
      const txt = fs.readFileSync(job.logPath, 'utf8');
      logTail = txt.split(/\r?\n/).slice(-40).join('\n');
    }
  } catch {
    // ignore
  }
  return { job, result, logTail };
}

export function writeJobResult(cwd, jobId, resultPayload, { status = 'completed', sessionId = '', exitCode = 0, error = null } = {}, dataDir = resolveDataDir()) {
  const job = getJob(cwd, jobId, dataDir);
  if (!job) return null;
  atomicWriteJson(job.resultPath, resultPayload, 0o600);
  return updateJobRecord(
    cwd,
    jobId,
    {
      status,
      sessionId: sessionId || job.sessionId || '',
      exitCode,
      error,
      endedAt: new Date().toISOString(),
    },
    dataDir,
  );
}

export function cancelJob(cwd, jobId, dataDir = resolveDataDir()) {
  const target = jobId
    ? getJob(cwd, jobId, dataDir)
    : listJobs(cwd, { limit: 10 }, dataDir).find((j) => j.status === 'running' || j.status === 'queued');
  if (!target) return { ok: false, error: 'No matching active job found.' };
  if (target.status !== 'running' && target.status !== 'queued') {
    return { ok: true, alreadyFinished: true, job: target };
  }

  if (target.pid && isProcessAlive(target.pid)) {
    try {
      process.kill(target.pid, 'SIGTERM');
    } catch {}
    setTimeout(() => {
      if (isProcessAlive(target.pid)) {
        try {
          process.kill(target.pid, 'SIGKILL');
        } catch {}
      }
    }, 1500).unref();
  }

  const updated = updateJobRecord(
    cwd,
    target.jobId,
    {
      status: 'cancelled',
      error: 'Cancelled by user.',
      endedAt: new Date().toISOString(),
    },
    dataDir,
  );
  return { ok: true, job: updated };
}

export function spawnBackgroundWorker({ cliScriptPath, cwd, jobId, dataDir = resolveDataDir() }) {
  const child = spawn(process.execPath, [cliScriptPath, 'worker', '--cwd', path.resolve(cwd), '--job-id', jobId, '--data-dir', dataDir], {
    cwd: path.resolve(cwd),
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, AC_DATA_DIR: dataDir },
  });
  child.unref();
  return updateJobRecord(cwd, jobId, { status: 'running', pid: child.pid }, dataDir);
}
