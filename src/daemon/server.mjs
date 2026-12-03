import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectEnvironment } from './lib/env-auth.mjs';
import {
  applyWorktreeToMain,
  collectReviewContext,
  createIsolatedWorktree,
  isGitRepo,
  listWorktrees,
  pruneWorktree,
} from './lib/git.mjs';
import { isProcessAlive } from './lib/jobs.mjs';
import { listOrchestrationTasks } from './lib/orchestrator.mjs';
import { PtyManager } from './lib/pty-manager.mjs';
import {
  isInternalPluginPath,
  loadWorkspaceConfig,
  readDaemonInfo,
  readLastWorkspaceCwd,
  resolveDataDir,
  saveLastWorkspaceCwd,
  saveWorkspaceConfig,
  writeDaemonInfo,
  writeHandoffFile,
} from './lib/state.mjs';
import { listClaudeSessions, listCodexSessions } from './lib/transcripts.mjs';
import { upgradeWebSocket } from './lib/ws-lite.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readBodyBuffer(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return {};
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(body.length),
    ...extraHeaders,
  });
  res.end(body);
}

function constantTimeEquals(a, b) {
  if (!a || !b) return false;
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function extractRequestTokens(req, urlObj) {
  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const sidecarHeader = String(req.headers['x-sidecar-token'] || '');
  const queryToken = urlObj.searchParams.get('token') || urlObj.searchParams.get('_sidecar_token') || '';
  const queryDaemonToken = urlObj.searchParams.get('daemonToken') || '';
  return { bearer, sidecarHeader, queryToken, queryDaemonToken };
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.js' || ext === '.mjs') return 'application/javascript; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.png') return 'image/png';
  return 'application/octet-stream';
}

const DAEMON_PROTOCOL_VERSION = 2;

function getSocketLockPath(dataDir, kind = 'inst') {
  let normalized = path.resolve(dataDir);
  try {
    normalized = fs.realpathSync(normalized);
  } catch {}
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  const base = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  return path.join(base, `ac-${kind}-${hash}.sock`);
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
 * Kernel-enforced single-owner daemon mutex using a bound Unix domain socket.
 * Automatically released by the OS kernel on process crash/SIGKILL — immune to
 * stale-lock rename TOCTOU races across concurrent contenders!
 */
async function acquireKernelInstanceSocket(dataDir) {
  const sockPath = getSocketLockPath(dataDir, 'inst');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const lockServer = net.createServer((s) => s.end());
    try {
      await new Promise((resolve, reject) => {
        lockServer.once('error', reject);
        lockServer.listen(sockPath, () => {
          lockServer.removeListener('error', reject);
          resolve();
        });
      });
      try {
        fs.chmodSync(sockPath, 0o600);
      } catch {}
      return { lockServer, sockPath };
    } catch (err) {
      try {
        lockServer.close();
      } catch {}
      if (err?.code !== 'EADDRINUSE') throw err;
      const live = await isUnixSocketLive(sockPath);
      if (live) return null; // Kernel confirms another live daemon owns this socket!
      try {
        fs.unlinkSync(sockPath);
      } catch {}
    }
  }
  return null;
}

export async function startAcDaemonServer(options = {}) {
  const dataDir = resolveDataDir(options.dataDir || '');
  const pluginRoot =
    options.pluginRoot ||
    process.env.PLUGIN_ROOT ||
    path.resolve(__dirname, '../..');
  const publicDir =
    options.publicDir ||
    path.join(pluginRoot, 'sidecars', 'ac_panel', 'public');
  const ptyBridgePath =
    options.ptyBridgePath ||
    path.join(pluginRoot, 'runtime', 'pty_bridge.py');

  const daemonToken = options.daemonToken || crypto.randomBytes(24).toString('hex');
  const wsStreamToken = crypto.randomBytes(24).toString('hex');
  const sidecarUiToken =
    options.sidecarUiToken ??
    (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || process.env.SIDECAR_TOKEN || '');

  // Probe SidecarApp early so we know whether Antigravity's SidecarManager spawned us
  let server = null;
  let sdkHandler = null;
  if (!options.disableSdk) {
    try {
      const sdk = await import('sidecar_sdk');
      const app = new sdk.SidecarApp();
      app.page('/', () => sdk.Response.html('<html></html>'));
      server = await app.run();
      const listeners = server.listeners('request');
      if (listeners.length > 0) {
        sdkHandler = listeners[0];
        server.removeAllListeners('request');
      }
    } catch {
      server = null;
    }
  }

  const isSidecarHost = Boolean(sdkHandler || sidecarUiToken || options.allowProxyMode);

  // Enforce kernel-level singleton ownership per dataDir BEFORE serving traffic.
  // If another live primary daemon already owns dataDir:
  //   - Sidecar UI host seamlessly enters Transparent Proxy Mode forwarding /api/* to the primary daemon!
  //   - Headless duplicate daemon exits cleanly to preserve singleton guarantee.
  let kernelLock = null;
  let proxyMode = false;
  if (!options.skipDiscoveryWrite && !options.allowMultipleInstances) {
    kernelLock = await acquireKernelInstanceSocket(dataDir);
    if (!kernelLock) {
      if (isSidecarHost) {
        proxyMode = true;
      } else {
        if (server) {
          try {
            server.close();
          } catch {}
        }
        throw new Error(`Another live AC daemon already owns ${dataDir}; refusing duplicate instance.`);
      }
    }
  }

  const ptyManager = proxyMode
    ? null
    : new PtyManager({
        ptyBridgePath,
        daemonToken,
        dataDir,
      });

  const wsClients = new Set();
  if (ptyManager) {
    ptyManager.on('pty-data', (msg) => {
      const frame = JSON.stringify({ type: 'pty_data', ...msg });
      for (const client of wsClients) {
        if (client.isOpen) client.sendText(frame);
      }
    });
    ptyManager.on('ac-event', (ev) => {
      const frame = JSON.stringify({ type: 'ac_event', event: ev, panes: ptyManager.listPanes() });
      for (const client of wsClients) {
        if (client.isOpen) client.sendText(frame);
      }
    });
  }

  const fallbackStartupCwd = isInternalPluginPath(process.cwd(), pluginRoot)
    ? os.homedir()
    : process.cwd();
  let activeWorkspaceCwd =
    options.defaultCwd ||
    process.env.AC_DEFAULT_CWD ||
    readLastWorkspaceCwd(dataDir, { pluginRoot }) ||
    fallbackStartupCwd;

  function rememberWorkspaceCwd(candidate) {
    if (!candidate) return activeWorkspaceCwd;
    const resolved = path.resolve(String(candidate));
    if (isInternalPluginPath(resolved, pluginRoot)) {
      return activeWorkspaceCwd;
    }
    if (resolved.includes(`${path.sep}.worktrees${path.sep}`)) {
      return resolved;
    }
    const saved = saveLastWorkspaceCwd(resolved, dataDir, { pluginRoot });
    if (saved) activeWorkspaceCwd = saved;
    return activeWorkspaceCwd;
  }

  function verifyAuth(req, urlObj) {
    const { bearer, sidecarHeader, queryToken, queryDaemonToken } = extractRequestTokens(req, urlObj);
    if (constantTimeEquals(bearer, daemonToken) || constantTimeEquals(queryDaemonToken, daemonToken)) {
      return { ok: true, kind: 'daemon' };
    }
    if (sidecarUiToken) {
      if (constantTimeEquals(sidecarHeader, sidecarUiToken) || constantTimeEquals(queryToken, sidecarUiToken)) {
        return { ok: true, kind: 'sidecar' };
      }
      return { ok: false };
    }
    // Fail-closed: NEVER serve index.html or any API/WS anonymously without a valid token!
    return { ok: false };
  }

  function corsHeaders(req) {
    const origin = String(req.headers.origin || '');
    if (!origin) return {};
    const allowed =
      origin === 'null' ||
      origin.startsWith('plugin://') ||
      /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
    if (!allowed) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Sidecar-Token',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    };
  }

  if (!server) {
    server = http.createServer();
    const bindPort = Number(options.port ?? process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ?? 0);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(bindPort, '127.0.0.1', resolve);
    });
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : 0;
  if (ptyManager) {
    ptyManager.setDaemonEndpoint(actualPort, daemonToken);
  }

  function proxyApiToPrimary(req, res, urlObj, cors) {
    const primary = readDaemonInfo(dataDir);
    if (!primary || !primary.port || !primary.daemonToken || (primary.pid && !isProcessAlive(Number(primary.pid)))) {
      sendJson(res, 503, { ok: false, error: 'Primary AC daemon is temporarily unavailable' }, cors);
      return;
    }
    const cleanParams = new URLSearchParams(urlObj.searchParams);
    cleanParams.delete('token');
    cleanParams.delete('_sidecar_token');
    cleanParams.delete('daemonToken');
    const qs = cleanParams.toString();
    const targetPath = qs ? `${urlObj.pathname}?${qs}` : urlObj.pathname;

    const proxyReq = http.request(
      {
        host: '127.0.0.1',
        port: primary.port,
        method: req.method,
        path: targetPath,
        headers: {
          Authorization: `Bearer ${primary.daemonToken}`,
          ...(req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {}),
          ...(req.headers['content-length'] ? { 'Content-Length': req.headers['content-length'] } : {}),
        },
      },
      (proxyRes) => {
        const chunks = [];
        proxyRes.on('data', (c) => chunks.push(c));
        proxyRes.on('end', () => {
          let buf = Buffer.concat(chunks);
          // Strip wsUrl on Sidecar proxy bootstrap so Sidecar UI stays HTTP-only and never sees wsToken
          if (urlObj.pathname === '/api/bootstrap' && (proxyRes.statusCode || 0) === 200) {
            try {
              const obj = JSON.parse(buf.toString('utf8'));
              obj.wsUrl = '';
              buf = Buffer.from(JSON.stringify(obj), 'utf8');
            } catch {}
          }
          res.writeHead(proxyRes.statusCode || 502, {
            'Content-Type': proxyRes.headers['content-type'] || 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': String(buf.length),
            ...cors,
          });
          res.end(buf);
        });
      },
    );

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: `Proxy to primary AC daemon failed: ${err?.message || err}` }, cors);
      }
    });

    req.pipe(proxyReq);
  }

  async function handleRequest(req, res) {
    const rawUrl = req.url || '/';
    const urlObj = new URL(rawUrl, `http://127.0.0.1:${actualPort}`);
    const pathname = urlObj.pathname;
    const cors = corsHeaders(req);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    // Delegate Antigravity Sidecar SDK helper endpoints directly
    if (sdkHandler && (pathname === '/preload.js' || pathname === '/_sidecar/info')) {
      sdkHandler(req, res);
      return;
    }

    // Per-pane scoped Hook callback auth (wrapped inside full error boundary so malformed hooks NEVER crash daemon!)
    if (req.method === 'POST' && (pathname === '/api/hooks/claude' || pathname === '/api/hooks/codex')) {
      if (proxyMode || !ptyManager) {
        sendJson(res, 403, { error: 'Hook endpoint only available on primary daemon' }, cors);
        return;
      }
      try {
        const { bearer } = extractRequestTokens(req, urlObj);
        const paneId = urlObj.searchParams.get('paneId') || '';
        const hookAuthorized =
          constantTimeEquals(bearer, daemonToken) || ptyManager.verifyPaneHookToken(paneId, bearer);
        if (!hookAuthorized) {
          sendJson(res, 403, { error: 'Forbidden: invalid pane hook credential' }, cors);
          return;
        }
        const agent = pathname.endsWith('/codex') ? 'codex' : 'claude';
        const eventName = urlObj.searchParams.get('event') || '';
        const payload = await readJsonBody(req);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          sendJson(res, 400, { error: 'Hook payload must be a JSON object' }, cors);
          return;
        }
        ptyManager.handleHookEvent({ paneId, agent, eventName, payload });
        sendJson(res, 200, {}, cors);
      } catch (err) {
        sendJson(res, 400, { error: err?.message || 'Malformed hook request' }, cors);
      }
      return;
    }

    // Auth check (strictly daemonToken or sidecarUiToken; wsStreamToken is NOT accepted on HTTP!)
    const auth = verifyAuth(req, urlObj);
    if (!auth.ok) {
      sendJson(res, 403, { error: 'Forbidden: missing or invalid AC token' }, cors);
      return;
    }

    // Static Sidecar UI files
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const safePath = path.resolve(publicDir, rel);
      if (!safePath.startsWith(path.resolve(publicDir)) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain', ...cors });
        res.end('Not found');
        return;
      }
      let content = fs.readFileSync(safePath);
      if (rel === 'index.html') {
        // NEVER embed master daemonToken in HTML; Sidecar UI uses its scoped sidecarToken only.
        // Also propagate ?token= onto /preload.js, /app.css, /app.js so strict asset auth succeeds under plugin://!
        const reqToken = auth.kind === 'sidecar' ? urlObj.searchParams.get('token') || sidecarUiToken || '' : '';
        const tokSuffix = reqToken ? `?token=${encodeURIComponent(reqToken)}` : '';
        const bootScript = `<script>window.__AC_BOOT__=${JSON.stringify({
          mode: 'sidecar',
          sidecarToken: reqToken,
          port: actualPort,
          defaultCwd: activeWorkspaceCwd,
        })};</script>`;
        let html = content.toString('utf8');
        if (tokSuffix) {
          html = html
            .replace('src="/preload.js"', `src="/preload.js${tokSuffix}"`)
            .replace('href="/app.css"', `href="/app.css${tokSuffix}"`)
            .replace('src="/app.js"', `src="/app.js${tokSuffix}"`);
        }
        content = Buffer.from(html.replace('</head>', `${bootScript}\n</head>`), 'utf8');
      }
      res.writeHead(200, {
        'Content-Type': contentTypeFor(safePath),
        'Cache-Control': 'no-store',
        'Content-Length': String(content.length),
        ...cors,
      });
      res.end(content);
      return;
    }

    // In Transparent Proxy Mode, forward all authenticated Sidecar /api/* calls straight to the primary daemon!
    if (proxyMode) {
      proxyApiToPrimary(req, res, urlObj, cors);
      return;
    }

    try {
      // --- Health & Bootstrap ---
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(
          res,
          200,
          {
            ok: true,
            protocolVersion: DAEMON_PROTOCOL_VERSION,
            pid: process.pid,
            port: actualPort,
            panes: ptyManager.listPanes().length,
            seq: ptyManager.globalSeq,
          },
          cors,
        );
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bootstrap') {
        const requestedCwd = urlObj.searchParams.get('cwd') || '';
        const cwd = requestedCwd && !isInternalPluginPath(requestedCwd, pluginRoot)
          ? rememberWorkspaceCwd(requestedCwd)
          : activeWorkspaceCwd;
        const envInfo = detectEnvironment();
        const wsConfig = loadWorkspaceConfig(cwd, dataDir);
        const panes = ptyManager.listPanes();
        const snapshots = {};
        const paneCursors = {};
        const eventSeq = ptyManager.globalSeq;
        for (const p of panes) {
          const snap = ptyManager.getSerializedSnapshot(p.paneId);
          snapshots[p.paneId] = snap;
          paneCursors[p.paneId] = snap ? snap.seq : 0;
        }
        const gitRepo = isGitRepo(cwd);
        sendJson(
          res,
          200,
          {
            ok: true,
            protocolVersion: DAEMON_PROTOCOL_VERSION,
            cwd,
            isGit: gitRepo,
            port: actualPort,
            // Scoped read-only WS stream token (never leaks master daemonToken to UI!)
            wsUrl:
              auth.kind === 'daemon'
                ? `ws://127.0.0.1:${actualPort}/ws?wsToken=${encodeURIComponent(wsStreamToken)}`
                : '',
            seq: eventSeq,
            eventSeq,
            paneCursors,
            env: envInfo,
            config: wsConfig,
            panes,
            snapshots,
            worktrees: gitRepo ? listWorktrees(cwd) : [],
            tasks: listOrchestrationTasks(cwd, { limit: 8 }),
          },
          cors,
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/workspace') {
        const body = await readJsonBody(req);
        const rawCwd = String(body.cwd || '').trim();
        if (!rawCwd) {
          sendJson(res, 400, { ok: false, error: 'Missing workspace path' }, cors);
          return;
        }
        const expanded = rawCwd.startsWith('~/') ? path.join(os.homedir(), rawCwd.slice(2)) : rawCwd;
        const resolved = path.resolve(expanded);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          sendJson(res, 400, { ok: false, error: `目录不存在：${resolved}` }, cors);
          return;
        }
        if (isInternalPluginPath(resolved, pluginRoot)) {
          sendJson(res, 400, { ok: false, error: '不能将插件安装目录设为项目工作区' }, cors);
          return;
        }
        const saved = rememberWorkspaceCwd(resolved);
        const gitRepo = isGitRepo(saved);
        sendJson(
          res,
          200,
          {
            ok: true,
            cwd: saved,
            isGit: gitRepo,
            worktrees: gitRepo ? listWorktrees(saved) : [],
          },
          cors,
        );
        return;
      }

      // --- Stream Long-Poll (Aux Pane plugin:// + MCP App Fallback) ---
      if (req.method === 'POST' && pathname === '/api/stream/poll') {
        const body = await readJsonBody(req);
        const result = await ptyManager.pollUpdates({
          sinceSeq: Number(body.sinceSeq) || 0,
          paneCursors: body.paneCursors && typeof body.paneCursors === 'object' ? body.paneCursors : null,
          eventSeq: body.eventSeq !== undefined ? Number(body.eventSeq) : null,
          paneIds: Array.isArray(body.paneIds) ? body.paneIds : null,
          maxWaitMs: Math.min(8000, Math.max(0, Number(body.maxWaitMs ?? 3000))),
        });
        sendJson(res, 200, { ok: true, ...result }, cors);
        return;
      }

      // --- Panes ---
      if (req.method === 'GET' && pathname === '/api/panes') {
        sendJson(res, 200, { ok: true, panes: ptyManager.listPanes(), seq: ptyManager.globalSeq }, cors);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/panes/spawn') {
        const body = await readJsonBody(req);
        if (body.cwd && !body.isWorktree && !String(body.cwd).includes(`${path.sep}.worktrees${path.sep}`)) {
          rememberWorkspaceCwd(body.cwd);
        }
        const summary = ptyManager.spawnPane({ ...body, cwd: body.cwd || activeWorkspaceCwd });
        sendJson(
          res,
          200,
          {
            ok: true,
            pane: summary,
            snapshot: ptyManager.getSerializedSnapshot(summary.paneId),
          },
          cors,
        );
        return;
      }

      const paneMatch = pathname.match(/^\/api\/panes\/([^/]+)\/([a-z-]+)$/);
      if (paneMatch) {
        const paneId = decodeURIComponent(paneMatch[1]);
        const action = paneMatch[2];
        const body = req.method === 'POST' ? await readJsonBody(req) : {};

        if (action === 'input' && req.method === 'POST') {
          const ok = ptyManager.writeRawInput(paneId, body.dataB64 ?? body.data ?? '', {
            isHuman: Boolean(body.isHuman),
            isBase64: body.dataB64 !== undefined,
          });
          sendJson(res, ok ? 200 : 404, { ok }, cors);
          return;
        }
        if (action === 'inject' && req.method === 'POST') {
          try {
            const resObj = ptyManager.injectPrompt(paneId, body.prompt || body.text || '', {
              stageOnly: Boolean(body.stageOnly),
              submit: body.submit !== false,
              force: Boolean(body.force),
              handoffPrefix: body.handoffPrefix || 'handoff',
              skills: Array.isArray(body.skills) ? body.skills : [],
            });
            sendJson(res, 200, { ok: true, ...resObj }, cors);
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err?.message || String(err) }, cors);
          }
          return;
        }
        if (action === 'resize' && req.method === 'POST') {
          const ok = ptyManager.resizePane(paneId, body.cols, body.rows);
          sendJson(res, ok ? 200 : 404, { ok }, cors);
          return;
        }
        if (action === 'signal' && req.method === 'POST') {
          const ok = ptyManager.signalPane(paneId, body.sig || 'SIGINT');
          sendJson(res, ok ? 200 : 404, { ok }, cors);
          return;
        }
        if (action === 'takeover' && req.method === 'POST') {
          const pane = ptyManager.setHumanTakeover(paneId, Boolean(body.enabled));
          sendJson(res, pane ? 200 : 404, { ok: Boolean(pane), pane }, cors);
          return;
        }
        if (action === 'snapshot' && req.method === 'GET') {
          const snap = ptyManager.getSerializedSnapshot(paneId);
          sendJson(res, snap ? 200 : 404, snap ? { ok: true, snapshot: snap } : { ok: false, error: 'Pane not found' }, cors);
          return;
        }
        if (action === 'screen' && req.method === 'GET') {
          const maxLines = Number(urlObj.searchParams.get('maxLines')) || 80;
          const screen = ptyManager.readCleanScreen(paneId, { maxLines });
          sendJson(res, screen ? 200 : 404, screen ? { ok: true, ...screen } : { ok: false, error: 'Pane not found' }, cors);
          return;
        }
        if (action === 'close' && req.method === 'POST') {
          const out = ptyManager.closePane(paneId, { keepHidden: Boolean(body.keepHidden) });
          sendJson(res, out.ok ? 200 : 404, out, cors);
          return;
        }
      }

      // --- Reactive Wait (Zero Polling) ---
      if (req.method === 'POST' && pathname === '/api/wait') {
        const body = await readJsonBody(req);
        const result = await ptyManager.waitForEvent({
          paneIds: Array.isArray(body.paneIds) ? body.paneIds : [],
          timeoutMs: Number(body.timeoutMs) || 120_000,
          stallThresholdMs: Number(body.stallThresholdMs) || 25_000,
        });
        sendJson(res, 200, { ok: true, ...result }, cors);
        return;
      }

      // --- Worktrees & Diff ---
      if (req.method === 'GET' && pathname === '/api/worktrees') {
        const cwd = urlObj.searchParams.get('cwd') || activeWorkspaceCwd;
        sendJson(
          res,
          200,
          {
            ok: true,
            isGit: isGitRepo(cwd),
            worktrees: isGitRepo(cwd) ? listWorktrees(cwd) : [],
          },
          cors,
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/worktrees/create') {
        const body = await readJsonBody(req);
        const cwd = body.cwd || activeWorkspaceCwd;
        const created = createIsolatedWorktree(cwd, {
          agent: body.agent || 'worker',
          slug: body.slug || '',
          baseRef: body.baseRef || 'HEAD',
          carryDirty: body.carryDirty !== false,
        });
        sendJson(res, 200, { ok: true, ...created }, cors);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/worktrees/apply') {
        const body = await readJsonBody(req);
        const out = applyWorktreeToMain(body.cwd || activeWorkspaceCwd, body.worktreePath, {
          overwriteUntracked: Boolean(body.overwriteUntracked),
        });
        sendJson(res, 200, { ok: true, ...out }, cors);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/worktrees/prune') {
        const body = await readJsonBody(req);
        const out = pruneWorktree(body.cwd || activeWorkspaceCwd, body.worktreePath, {
          deleteBranch: body.deleteBranch !== false,
          force: Boolean(body.force),
        });
        sendJson(res, 200, { ok: true, ...out }, cors);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/diff') {
        const cwd = urlObj.searchParams.get('cwd') || activeWorkspaceCwd;
        const scope = urlObj.searchParams.get('scope') || 'uncommitted';
        const base = urlObj.searchParams.get('base') || '';
        const diffCtx = isGitRepo(cwd) ? collectReviewContext(cwd, { scope, base }) : { empty: true, changedFiles: [], diff: '', stat: '' };
        sendJson(res, 200, { ok: true, ...diffCtx }, cors);
        return;
      }

      // --- Setup, Config, Sessions & Tasks ---
      if (req.method === 'GET' && pathname === '/api/setup') {
        const cwd = urlObj.searchParams.get('cwd') || activeWorkspaceCwd;
        sendJson(
          res,
          200,
          {
            ok: true,
            env: detectEnvironment(),
            config: loadWorkspaceConfig(cwd, dataDir),
          },
          cors,
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/setup') {
        const body = await readJsonBody(req);
        const cwd = body.cwd || activeWorkspaceCwd;
        const patch = {};
        if (typeof body.reviewGateEnabled === 'boolean') patch.reviewGateEnabled = body.reviewGateEnabled;
        if (typeof body.oauthProtected === 'boolean') patch.oauthProtected = body.oauthProtected;
        if (typeof body.allowDestructiveInWorktree === 'boolean') patch.allowDestructiveInWorktree = body.allowDestructiveInWorktree;
        if (typeof body.maxAutoRounds === 'number') patch.maxAutoRounds = body.maxAutoRounds;
        const next = saveWorkspaceConfig(cwd, patch, dataDir);
        sendJson(res, 200, { ok: true, config: next }, cors);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        const cwd = urlObj.searchParams.get('cwd') || activeWorkspaceCwd;
        sendJson(
          res,
          200,
          {
            ok: true,
            claude: listClaudeSessions(cwd, { limit: 10 }),
            codex: listCodexSessions({ limit: 10 }),
          },
          cors,
        );
        return;
      }

      if (req.method === 'GET' && pathname === '/api/tasks') {
        const cwd = urlObj.searchParams.get('cwd') || activeWorkspaceCwd;
        sendJson(res, 200, { ok: true, tasks: listOrchestrationTasks(cwd, { limit: 15 }) }, cors);
        return;
      }

      // Save pasted clipboard image to .ac/handoffs/ and return absolute path for TUI injection
      if (req.method === 'POST' && pathname === '/api/upload-image') {
        const body = await readJsonBody(req);
        const cwd = body.cwd || activeWorkspaceCwd;
        const ext = String(body.ext || 'png').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'png';
        const dataBuf = Buffer.from(String(body.dataB64 || ''), 'base64');
        if (!dataBuf.length) {
          sendJson(res, 400, { ok: false, error: 'Empty image payload' }, cors);
          return;
        }
        const imgDir = path.join(path.resolve(cwd), '.ac', 'images');
        fs.mkdirSync(imgDir, { recursive: true });
        const imgPath = path.join(imgDir, `paste-${Date.now()}-${crypto.randomBytes(2).toString('hex')}.${ext}`);
        fs.writeFileSync(imgPath, dataBuf);
        sendJson(res, 200, { ok: true, path: imgPath }, cors);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/handoff') {
        const body = await readJsonBody(req);
        const cwd = body.cwd || activeWorkspaceCwd;
        const filePath = writeHandoffFile(cwd, body.prefix || 'handoff', String(body.content || ''));
        sendJson(res, 200, { ok: true, path: filePath }, cors);
        return;
      }

      sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${req.method} ${pathname}` }, cors);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) }, cors);
    }
  }

  server.on('request', handleRequest);

  server.on('upgrade', (req, socket, head) => {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    if (proxyMode || !ptyManager || urlObj.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const wsTokenParam = urlObj.searchParams.get('wsToken') || '';
    const wsScopedOk = constantTimeEquals(wsTokenParam, wsStreamToken);
    const auth = wsScopedOk ? { ok: true, kind: 'ws-stream' } : verifyAuth(req, urlObj);
    if (!auth.ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const ws = upgradeWebSocket(req, socket, head);
    if (!ws) return;
    const isReadOnlyStream = auth.kind === 'ws-stream';
    wsClients.add(ws);

    const sinceSeqParam = Number(urlObj.searchParams.get('sinceSeq'));
    const hasSinceSeq = Number.isFinite(sinceSeqParam) && sinceSeqParam >= 0 && urlObj.searchParams.has('sinceSeq');
    let parsedPaneCursors = null;
    if (urlObj.searchParams.has('paneCursors')) {
      try {
        const obj = JSON.parse(urlObj.searchParams.get('paneCursors') || '{}');
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedPaneCursors = obj;
      } catch {}
    }
    const eventSeqParam = urlObj.searchParams.has('eventSeq') ? Number(urlObj.searchParams.get('eventSeq')) : null;

    ws.sendJson({
      type: 'hello',
      readOnly: isReadOnlyStream,
      panes: ptyManager.listPanes(),
    });

    // Atomic per-pane gap-free replay: frames carry `replaying: true` without advancing client
    // cursors until `replay_complete` commits per-pane cursors & eventSeq at the very end!
    if (hasSinceSeq || parsedPaneCursors) {
      const replay = ptyManager.getReplaySince(hasSinceSeq ? sinceSeqParam : 0, null, {
        paneCursors: parsedPaneCursors,
        eventSeq: eventSeqParam,
      });
      for (const [, snap] of Object.entries(replay.resyncSnapshots || {})) {
        ws.sendJson({ type: 'snapshot', replaying: true, ...snap });
      }
      for (const [paneId, dataB64] of Object.entries(replay.chunksByPane || {})) {
        if (dataB64) {
          ws.sendJson({ type: 'pty_data', replaying: true, paneId, dataB64 });
        }
      }
      for (const ev of replay.events || []) {
        ws.sendJson({ type: 'ac_event', replaying: true, event: ev, panes: ptyManager.listPanes() });
      }
      ws.sendJson({
        type: 'replay_complete',
        seq: replay.nextSeq,
        paneCursors: replay.nextPaneCursors,
        eventSeq: replay.nextEventSeq,
      });
    }

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
        // Scoped wsToken is strictly read-only stream; input/resize require master daemonToken
        // (Global MCP App writes via host-authenticated ac_pty_write / ac_pty_resize MCP tools!)
        if ((msg.type === 'input' || msg.type === 'resize') && isReadOnlyStream) {
          ws.sendJson({ type: 'error', code: 'read_only_stream', message: 'Scoped wsToken is read-only; use authenticated MCP write tools.' });
          return;
        }
        if (msg.type === 'input' && msg.paneId) {
          ptyManager.writeRawInput(msg.paneId, msg.dataB64 ?? msg.data ?? '', {
            isHuman: msg.isHuman !== false,
            isBase64: msg.dataB64 !== undefined,
          });
        } else if (msg.type === 'resize' && msg.paneId) {
          ptyManager.resizePane(msg.paneId, msg.cols, msg.rows);
        } else if (msg.type === 'snapshot' && msg.paneId) {
          const snap = ptyManager.getSerializedSnapshot(msg.paneId);
          if (snap) ws.sendJson({ type: 'snapshot', ...snap });
        } else if (msg.type === 'ping') {
          ws.sendJson({ type: 'pong', ts: Date.now() });
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.on('close', () => {
      wsClients.delete(ws);
    });
  });

  // Persist daemon discovery metadata (0600) ONLY on the primary daemon (never in Sidecar proxy mode)
  if (!options.skipDiscoveryWrite && !proxyMode) {
    writeDaemonInfo(
      {
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        pid: process.pid,
        port: actualPort,
        daemonToken,
        startedAt: Date.now(),
        dataDir,
      },
      dataDir,
    );
  }

  // Emit standalone SidecarManager handshake line when running outside sidecar_sdk
  if (!sdkHandler && !options.silentHandshake) {
    process.stdout.write(`${JSON.stringify({ web_port: actualPort })}\n`);
  }

  const releaseInstanceLock = () => {
    if (kernelLock) {
      const { lockServer, sockPath } = kernelLock;
      kernelLock = null;
      try {
        lockServer.close();
      } catch {}
      try {
        fs.unlinkSync(sockPath);
      } catch {}
    }
  };
  process.once('exit', releaseInstanceLock);

  const close = () =>
    new Promise((resolve) => {
      for (const ws of wsClients) {
        try {
          ws.close(1001, 'daemon shutdown');
        } catch {}
      }
      wsClients.clear();
      if (ptyManager) ptyManager.shutdownAll();
      releaseInstanceLock();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close(() => resolve());
    });

  return {
    server,
    port: actualPort,
    proxyMode,
    daemonToken,
    dataDir,
    ptyManager,
    close,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isMainModule()) {
  startAcDaemonServer().catch((err) => {
    console.error('[AC Daemon] Fatal error:', err);
    process.exit(1);
  });
}
