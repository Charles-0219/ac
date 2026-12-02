import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startAcDaemonServer } from '../src/daemon/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '../plugins/ac');

function httpRequest({ port, method = 'GET', pathname = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        headers: {
          ...headers,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function connectRawWs(port, query) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      const key = crypto.randomBytes(16).toString('base64');
      sock.write(
        [
          `GET /ws?${query} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
    });
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx !== -1) {
        const header = buf.subarray(0, idx).toString('utf8');
        const rest = buf.subarray(idx + 4);
        resolve({ sock, header, rest });
      }
    });
    sock.on('error', reject);
  });
}

test('AC daemon enforces Bearer auth, streams over HTTP Long-Poll + WebSocket, and ingests hooks', async () => {
  const tmpBase = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'ac-daemon-test-'));
  const daemon = await startAcDaemonServer({
    dataDir: tmpDir,
    pluginRoot: PLUGIN_ROOT,
    defaultCwd: tmpDir,
    disableSdk: true,
    silentHandshake: true,
    port: 0,
  });

  try {
    // 1. Unauthorized API calls must be rejected (403)
    const unauth = await httpRequest({ port: daemon.port, pathname: '/api/health' });
    assert.equal(unauth.status, 403);

    // 2. Authorized health & bootstrap
    const authHeaders = { Authorization: `Bearer ${daemon.daemonToken}` };
    const health = await httpRequest({ port: daemon.port, pathname: '/api/health', headers: authHeaders });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    // 3. Spawn live PTY pane & receive output via HTTP Long-Poll
    const spawned = await httpRequest({
      port: daemon.port,
      method: 'POST',
      pathname: '/api/panes/spawn',
      headers: authHeaders,
      body: {
        paneId: 'demo-shell',
        agent: 'shell',
        cwd: tmpDir,
        cmd: '/bin/sh',
        args: ['-c', 'echo AC_LONG_POLL_OK; sleep 3'],
      },
    });
    assert.equal(spawned.status, 200);
    assert.equal(spawned.json.pane.paneId, 'demo-shell');

    const poll = await httpRequest({
      port: daemon.port,
      method: 'POST',
      pathname: '/api/stream/poll',
      headers: authHeaders,
      body: { sinceSeq: 0, maxWaitMs: 2000 },
    });
    assert.equal(poll.status, 200);
    assert.ok(poll.json.seq > 0);

    // 4. Test non-invasive Claude HTTP hook ingestion
    const hookRes = await httpRequest({
      port: daemon.port,
      method: 'POST',
      pathname: '/api/hooks/claude?paneId=demo-shell&event=Stop',
      headers: authHeaders,
      body: { session_id: 'sess-123', last_assistant_message: 'Done fixing auth!' },
    });
    assert.equal(hookRes.status, 200);
    const screenRes = await httpRequest({
      port: daemon.port,
      pathname: '/api/panes/demo-shell/screen',
      headers: authHeaders,
    });
    assert.equal(screenRes.json.status, 'done');
    assert.equal(screenRes.json.lastAssistantMessage, 'Done fixing auth!');

    // 5. Test WebSocket upgrade with Bearer token
    const ws = await connectRawWs(daemon.port, `daemonToken=${encodeURIComponent(daemon.daemonToken)}`);
    assert.match(ws.header, /101 Switching Protocols/);
    ws.sock.destroy();

    // 6. Test clipboard image upload endpoint
    const imgRes = await httpRequest({
      port: daemon.port,
      method: 'POST',
      pathname: '/api/upload-image',
      headers: authHeaders,
      body: { cwd: tmpDir, ext: 'png', dataB64: Buffer.from('fake-png-bytes').toString('base64') },
    });
    assert.equal(imgRes.status, 200);
    assert.ok(fs.existsSync(imgRes.json.path));
  } finally {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
