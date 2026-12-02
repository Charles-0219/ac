import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isProcessAlive } from './jobs.mjs';
import { readDaemonInfo, resolveDataDir } from './state.mjs';

function httpJsonRequest({ port, token, method = 'GET', pathname = '/', body = null, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        timeout: timeoutMs,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload
            ? {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': String(payload.length),
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          resolve({ status: res.statusCode || 0, data: parsed });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Daemon request timed out (${method} ${pathname})`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export const REQUIRED_DAEMON_PROTOCOL = 2;

export async function probeRunningDaemon(dataDir = resolveDataDir()) {
  const info = readDaemonInfo(dataDir);
  if (!info || !info.port || !info.daemonToken) return null;
  if (info.pid && !isProcessAlive(info.pid)) return null;
  try {
    const res = await httpJsonRequest({
      port: info.port,
      token: info.daemonToken,
      method: 'GET',
      pathname: '/api/health',
      timeoutMs: 1500,
    });
    if (res.status === 200 && res.data?.ok) {
      // Strictly trust the authenticated health response (not unverified file metadata)
      const proto = Number(res.data.protocolVersion || 1);
      const livePanes = Number(res.data.panes || 0);
      if (proto < REQUIRED_DAEMON_PROTOCOL) {
        return { ...info, legacy: true, protocolVersion: proto, livePanes };
      }
      return { ...info, legacy: false, protocolVersion: proto, livePanes };
    }
  } catch {
    return null;
  }
  return null;
}

async function terminateProcessAndConfirm(pid, graceMs = 1500) {
  if (!pid || !isProcessAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
    const killDeadline = Date.now() + 800;
    while (Date.now() < killDeadline && isProcessAlive(pid)) {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
}

function getStartupSocketPath(dataDir) {
  let normalized = path.resolve(dataDir);
  try {
    normalized = fs.realpathSync(normalized);
  } catch {}
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  const base = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  return path.join(base, `ac-start-${hash}.sock`);
}

function isUnixSocketLive(sockPath) {
  return new Promise((resolve) => {
    const c = net.connect(sockPath);
    const done = (live) => {
      c.destroy();
      resolve(live);
    };
    c.once('connect', () => done(true));
    c.once('error', () => done(false));
  });
}

/**
 * Kernel-enforced cross-process startup lock using a Unix domain socket bind.
 * Immune to stale-lock rename/unlink TOCTOU races: if the holder crashes,
 * the OS kernel immediately refuses connects so a contender safely reclaims.
 */
async function tryAcquireKernelStartLock(dataDir) {
  const sockPath = getStartupSocketPath(dataDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const server = net.createServer((s) => s.end());
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(sockPath, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      try {
        fs.chmodSync(sockPath, 0o600);
      } catch {}
      return () => {
        try {
          server.close();
        } catch {}
        try {
          fs.unlinkSync(sockPath);
        } catch {}
      };
    } catch (err) {
      try {
        server.close();
      } catch {}
      if (err?.code !== 'EADDRINUSE') return null;
      const live = await isUnixSocketLive(sockPath);
      if (live) return null;
      try {
        fs.unlinkSync(sockPath);
      } catch {}
    }
  }
  return null;
}

/**
 * Ensures a v0.2+ persistent AC PTY daemon is running:
 *  - Reuses compatible v0.2+ daemon immediately.
 *  - Never silently kills a legacy v0.1 daemon that still has active live panes!
 *  - Serializes concurrent cold starts via kernel-enforced Unix domain socket lock.
 */
export async function ensureDaemon({ pluginRoot, dataDir = resolveDataDir(), daemonEntryPath = '', forceUpgradeLegacy = false } = {}) {
  const existing = await probeRunningDaemon(dataDir);
  if (existing && !existing.legacy) return existing;
  if (existing && existing.legacy && existing.livePanes > 0 && !forceUpgradeLegacy) {
    throw new Error(
      `Legacy AC v0.1 daemon (PID ${existing.pid}) is running with ${existing.livePanes} active live pane(s). Close/drain those panes or restart the AC sidecar manually before upgrading to protocol v2.`,
    );
  }

  const waitDeadline = Date.now() + 12_000;
  let releaseLock = null;

  while (Date.now() < waitDeadline) {
    releaseLock = await tryAcquireKernelStartLock(dataDir);
    if (releaseLock) break;
    const ready = await probeRunningDaemon(dataDir);
    if (ready && !ready.legacy) return ready;
    await new Promise((r) => setTimeout(r, 120));
  }

  if (!releaseLock) {
    const ready = await probeRunningDaemon(dataDir);
    if (ready && !ready.legacy) return ready;
    throw new Error('Timed out waiting for concurrent AC daemon startup lock.');
  }

  let spawnedChildPid = null;
  let startedOk = false;
  try {
    const alreadyUp = await probeRunningDaemon(dataDir);
    if (alreadyUp && !alreadyUp.legacy) {
      startedOk = true;
      return alreadyUp;
    }

    if (alreadyUp && alreadyUp.legacy) {
      if (alreadyUp.livePanes > 0 && !forceUpgradeLegacy) {
        throw new Error(
          `Legacy AC v0.1 daemon (PID ${alreadyUp.pid}) has ${alreadyUp.livePanes} active pane(s); refusing silent termination.`,
        );
      }
      if (alreadyUp.pid) {
        await terminateProcessAndConfirm(alreadyUp.pid, 2000);
      }
    }

    const runtimeEntry = path.join(pluginRoot, 'runtime', 'daemon.mjs');
    const legacySidecarEntry = path.join(pluginRoot, 'sidecars', 'ac_panel', 'main.mjs');
    const entry =
      daemonEntryPath ||
      (fs.existsSync(runtimeEntry) ? runtimeEntry : legacySidecarEntry);
    const child = spawn(process.execPath, [entry], {
      cwd: pluginRoot,
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        PLUGIN_ROOT: pluginRoot,
        PLUGIN_DATA: dataDir,
        AC_DATA_DIR: dataDir,
        ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      },
    });
    spawnedChildPid = child.pid;
    child.unref();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const ready = await probeRunningDaemon(dataDir);
      if (ready && !ready.legacy) {
        startedOk = true;
        return ready;
      }
      if (spawnedChildPid && !isProcessAlive(spawnedChildPid)) {
        throw new Error('AC daemon process exited before becoming healthy.');
      }
    }
    throw new Error('Timed out waiting for AC persistent daemon to start.');
  } finally {
    if (!startedOk && spawnedChildPid) {
      await terminateProcessAndConfirm(spawnedChildPid, 1500);
    }
    releaseLock();
  }
}

export async function callDaemon({ pluginRoot, dataDir = resolveDataDir(), daemonEntryPath = '', method = 'GET', pathname = '/', body = null, timeoutMs = 15_000 }) {
  const info = await ensureDaemon({ pluginRoot, dataDir, daemonEntryPath });
  const res = await httpJsonRequest({
    port: info.port,
    token: info.daemonToken,
    method,
    pathname,
    body,
    timeoutMs,
  });
  return { ...res, daemon: info };
}
