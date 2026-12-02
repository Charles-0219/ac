import crypto from 'node:crypto';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Minimal RFC-6455 WebSocket server connection helper (zero third-party dependencies).
 * Supports text (opcode 0x1), binary (opcode 0x2), close (0x8), ping (0x9), pong (0xA).
 */
export function upgradeWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash('sha1').update(`${key}${WS_MAGIC}`).digest('base64');
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n');

  socket.setNoDelay(true);
  socket.write(headers);

  let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  const listeners = { message: [], close: [], error: [] };

  function emit(ev, arg) {
    for (const fn of listeners[ev]) {
      try {
        fn(arg);
      } catch {
        // isolate callback errors
      }
    }
  }

  function encodeFrame(opcode, payloadBuf) {
    const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), 'utf8');
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
  }

  function sendText(text) {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
      return true;
    } catch {
      return false;
    }
  }

  function sendJson(obj) {
    return sendText(JSON.stringify(obj));
  }

  function close(code = 1000, reason = '') {
    if (closed) return;
    closed = true;
    try {
      const rBuf = Buffer.from(String(reason || ''), 'utf8');
      const payload = Buffer.alloc(2 + rBuf.length);
      payload.writeUInt16BE(code, 0);
      rBuf.copy(payload, 2);
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeFrame(0x8, payload));
      }
    } catch {}
    try {
      socket.end();
    } catch {}
    emit('close', { code, reason });
  }

  let fragOpcode = 0;
  let fragChunks = [];

  function processBuffer() {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < offset + 2) return;
        payloadLen = buf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buf.length < offset + 8) return;
        const bigLen = buf.readBigUInt64BE(offset);
        if (bigLen > 16n * 1024n * 1024n) {
          close(1009, 'Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;

      let payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + payloadLen));
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= mask[i & 3];
        }
      }
      buf = buf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        close(1000, 'client close');
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (!closed && !socket.destroyed && socket.writable) {
          socket.write(encodeFrame(0xa, payload));
        }
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          emit('message', opcode === 0x1 ? payload.toString('utf8') : payload);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
        }
      } else if (opcode === 0x0 && fragOpcode !== 0) {
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          emit('message', op === 0x1 ? full.toString('utf8') : full);
        }
      }
    }
  }

  socket.on('data', (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    processBuffer();
  });

  socket.on('close', () => {
    if (!closed) {
      closed = true;
      emit('close', { code: 1006, reason: 'socket closed' });
    }
  });

  socket.on('error', (err) => {
    emit('error', err);
    if (!closed) {
      closed = true;
      emit('close', { code: 1006, reason: err?.message || 'socket error' });
    }
  });

  if (buf.length > 0) processBuffer();

  return {
    sendText,
    sendJson,
    close,
    get isOpen() {
      return !closed && !socket.destroyed;
    },
    on(event, fn) {
      if (listeners[event]) listeners[event].push(fn);
    },
  };
}
