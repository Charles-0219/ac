import { spawn } from 'node:child_process';
import http from 'node:http';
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
      return info;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Ensures the persistent AC PTY daemon is running (reusing Antigravity's Sidecar
 * daemon when already active, or spawning a detached host daemon when MCP boots first).
 */
export async function ensureDaemon({ pluginRoot, dataDir = resolveDataDir(), daemonEntryPath = '' } = {}) {
  const existing = await probeRunningDaemon(dataDir);
  if (existing) return existing;

  const entry = daemonEntryPath || path.join(pluginRoot, 'sidecars', 'ac_panel', 'main.mjs');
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
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const ready = await probeRunningDaemon(dataDir);
    if (ready) return ready;
  }
  throw new Error('Timed out waiting for AC persistent daemon to start.');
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
