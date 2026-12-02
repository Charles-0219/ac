import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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
import { listOrchestrationTasks } from './lib/orchestrator.mjs';
import { PtyManager } from './lib/pty-manager.mjs';
import {
  loadWorkspaceConfig,
  resolveDataDir,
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
  const sidecarUiToken =
    options.sidecarUiToken ??
    (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || process.env.SIDECAR_TOKEN || '');

  const ptyManager = new PtyManager({
    ptyBridgePath,
    daemonToken,
    dataDir,
  });

  const wsClients = new Set();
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

  let activeWorkspaceCwd = options.defaultCwd || process.env.AC_DEFAULT_CWD || process.cwd();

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
    // Standalone test/dev mode when no Sidecar UI token is set: still require daemonToken for /api/*
    if (urlObj.pathname.startsWith('/api/') || urlObj.pathname === '/ws') {
      return { ok: false };
    }
    return { ok: true, kind: 'static' };
  }

  function corsHeaders(req) {
    const origin = req.headers.origin;
    if (!origin) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Sidecar-Token',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    };
  }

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
  ptyManager.setDaemonEndpoint(actualPort, daemonToken);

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

    // Auth check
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
        const reqToken = urlObj.searchParams.get('token') || sidecarUiToken || '';
        const bootScript = `<script>window.__AC_BOOT__=${JSON.stringify({
          mode: 'sidecar',
          sidecarToken: reqToken,
          daemonToken: auth.kind === 'sidecar' || !sidecarUiToken ? daemonToken : '',
          port: actualPort,
          defaultCwd: activeWorkspaceCwd,
        })};</script>`;
        content = Buffer.from(content.toString('utf8').replace('</head>', `${bootScript}\n</head>`), 'utf8');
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

    try {
      // --- Health & Bootstrap ---
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(
          res,
          200,
          {
            ok: true,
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
        const cwd = urlObj.searchParams.get('cwd') || activeWorkspaceCwd;
        activeWorkspaceCwd = cwd;
        const envInfo = detectEnvironment();
        const wsConfig = loadWorkspaceConfig(cwd, dataDir);
        const panes = ptyManager.listPanes();
        const snapshots = {};
        for (const p of panes) {
          snapshots[p.paneId] = ptyManager.getSerializedSnapshot(p.paneId);
        }
        sendJson(
          res,
          200,
          {
            ok: true,
            cwd,
            port: actualPort,
            wsUrl: `ws://127.0.0.1:${actualPort}/ws?daemonToken=${encodeURIComponent(daemonToken)}`,
            seq: ptyManager.globalSeq,
            env: envInfo,
            config: wsConfig,
            panes,
            snapshots,
            worktrees: isGitRepo(cwd) ? listWorktrees(cwd) : [],
            tasks: listOrchestrationTasks(cwd, { limit: 8 }),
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
        if (body.cwd) activeWorkspaceCwd = body.cwd;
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
          const resObj = ptyManager.injectPrompt(paneId, body.prompt || body.text || '', {
            stageOnly: Boolean(body.stageOnly),
            submit: body.submit !== false,
            force: Boolean(body.force),
            handoffPrefix: body.handoffPrefix || 'handoff',
          });
          sendJson(res, 200, { ok: true, ...resObj }, cors);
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

      // --- Non-Invasive Hook Ingestion (Claude Code / Codex) ---
      if (req.method === 'POST' && (pathname === '/api/hooks/claude' || pathname === '/api/hooks/codex')) {
        const agent = pathname.endsWith('/codex') ? 'codex' : 'claude';
        const paneId = urlObj.searchParams.get('paneId') || '';
        const eventName = urlObj.searchParams.get('event') || '';
        const payload = await readJsonBody(req);
        const result = ptyManager.handleHookEvent({ paneId, agent, eventName, payload });
        // Always return 200 empty JSON object so Claude/Codex hooks never block unnecessarily
        sendJson(res, 200, result.ok ? {} : {}, cors);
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
        const out = applyWorktreeToMain(body.cwd || activeWorkspaceCwd, body.worktreePath);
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
    if (urlObj.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = verifyAuth(req, urlObj);
    if (!auth.ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const ws = upgradeWebSocket(req, socket, head);
    if (!ws) return;
    wsClients.add(ws);

    ws.sendJson({
      type: 'hello',
      seq: ptyManager.globalSeq,
      panes: ptyManager.listPanes(),
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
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

  // Persist daemon discovery metadata (0600) so MCP server & hooks share this exact live daemon
  if (!options.skipDiscoveryWrite) {
    writeDaemonInfo(
      {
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

  const close = () =>
    new Promise((resolve) => {
      for (const ws of wsClients) {
        try {
          ws.close(1001, 'daemon shutdown');
        } catch {}
      }
      wsClients.clear();
      ptyManager.shutdownAll();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close(() => resolve());
    });

  return {
    server,
    port: actualPort,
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
