import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Encodes a workspace path to match Claude Code's ~/.claude/projects/<encoded> directory naming.
 */
export function encodeClaudeProjectDir(cwd) {
  return path.resolve(cwd).replace(/[\/\\:._ ]/g, '-');
}

function readJsonlTail(filePath, maxLines = 200) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const lines = text.split(/\r?\n/).filter(Boolean);
    const slice = lines.slice(-maxLines);
    const out = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // ignore partial trailing line
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function listClaudeSessions(cwd, { limit = 10 } = {}) {
  const base = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(base)) return [];
  const encoded = encodeClaudeProjectDir(cwd);
  const exactDir = path.join(base, encoded);
  const dirs = fs.existsSync(exactDir) ? [exactDir] : [];

  const sessions = [];
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        sessions.push({
          agent: 'claude',
          sessionId: name.replace(/\.jsonl$/, ''),
          transcriptPath: full,
          updatedAt: st.mtime.toISOString(),
          sizeBytes: st.size,
        });
      } catch {
        // skip
      }
    }
  }
  return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

export function readClaudeLastAssistantMessage(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const entries = readJsonlTail(transcriptPath, 250);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const msg = entry?.message || entry;
    if (msg?.role === 'assistant' || entry?.type === 'assistant') {
      const content = msg?.content;
      if (typeof content === 'string' && content.trim()) return content.trim();
      if (Array.isArray(content)) {
        const texts = content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text.trim())
          .filter(Boolean);
        if (texts.length > 0) return texts.join('\n\n');
      }
    }
  }
  return null;
}

export function listCodexSessions({ limit = 10 } = {}) {
  const base = path.join(os.homedir(), '.codex', 'sessions');
  if (!fs.existsSync(base)) return [];
  const found = [];

  function walk(dir, depth = 0) {
    if (depth > 4) return;
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(full, depth + 1);
      } else if (item.isFile() && item.name.endsWith('.jsonl') && item.name.startsWith('rollout-')) {
        try {
          const st = fs.statSync(full);
          const m = item.name.match(/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i);
          found.push({
            agent: 'codex',
            sessionId: m ? m[1] : item.name.replace(/\.jsonl$/, ''),
            transcriptPath: full,
            updatedAt: st.mtime.toISOString(),
            sizeBytes: st.size,
          });
        } catch {
          // ignore
        }
      }
    }
  }

  walk(base);
  return found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

export function readCodexLastAssistantMessage(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const entries = readJsonlTail(transcriptPath, 250);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    // Handle Codex JSONL rollout formats (response_item / item.completed / agent_message)
    const payload = entry?.payload || entry?.item || entry;
    if (payload?.type === 'agent_message' && typeof payload?.text === 'string' && payload.text.trim()) {
      return payload.text.trim();
    }
    if (payload?.role === 'assistant' && Array.isArray(payload?.content)) {
      const texts = payload.content
        .map((c) => c?.text || c?.output_text || '')
        .filter((t) => typeof t === 'string' && t.trim());
      if (texts.length > 0) return texts.join('\n\n');
    }
  }
  return null;
}
