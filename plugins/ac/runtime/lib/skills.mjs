import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from './state.mjs';

const VALID_REF_RE = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?$/;
const COMPANION_DIRS = ['references', 'examples', 'resources'];
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store']);
const MAX_SINGLE_FILE_BYTES = 128 * 1024;
const MAX_SKILL_BUNDLE_BYTES = 256 * 1024;

const SCOPE_PRIORITY = Object.freeze({
  workspace: 1,
  user: 2,
  plugin: 3,
  builtin: 4,
});

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isSubpath(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isLikelyTextFile(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

/**
 * Lightweight zero-dependency YAML frontmatter parser for SKILL.md (`name`, `description`).
 */
export function parseSkillFrontmatter(markdown) {
  const text = String(markdown || '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { name: '', description: '' };

  const lines = match[1].split(/\r?\n/);
  const result = { name: '', description: '' };
  let activeKey = '';
  let blockLines = [];

  const flushBlock = () => {
    if (activeKey && blockLines.length > 0) {
      result[activeKey] = blockLines.join(' ').replace(/\s+/g, ' ').trim();
    }
    activeKey = '';
    blockLines = [];
  };

  for (const rawLine of lines) {
    if (activeKey && (/^\s+/.test(rawLine) || rawLine.trim() === '')) {
      if (rawLine.trim()) blockLines.push(rawLine.trim());
      continue;
    }
    flushBlock();
    const kv = rawLine.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (key !== 'name' && key !== 'description') continue;
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      activeKey = key;
      blockLines = [];
    } else {
      result[key] = val.replace(/^['"]|['"]$/g, '').trim();
    }
  }
  flushBlock();
  return result;
}

function loadPluginDisabledMap(homeDir) {
  const cfgPath = path.join(homeDir, '.gemini', 'config', 'config.json');
  const cfg = readJsonSafe(cfgPath, null);
  const pluginsCfg = cfg && typeof cfg.plugins === 'object' && cfg.plugins ? cfg.plugins : {};
  const map = new Map();
  for (const [dirName, entry] of Object.entries(pluginsCfg)) {
    if (entry && typeof entry.enabled === 'boolean') {
      map.set(dirName, entry.enabled);
    }
  }
  return map;
}

/**
 * Builds the allowlisted skill search roots in strict Antigravity precedence order:
 *   1. workspace (.agents/skills, .claude/skills)
 *   2. user (~/.agents/skills, ~/.gemini/config/skills)
 *   3. plugin (~/.gemini/config/plugins/<dir>/skills) — enabled plugins only
 *   4. builtin (~/.gemini/antigravity/builtin/skills)
 */
export function getSkillSearchRoots(cwd, options = {}) {
  if (Array.isArray(options.roots)) {
    return options.roots.map((r) => ({
      dir: path.resolve(r.dir),
      scope: r.scope || 'workspace',
      namespace: r.namespace || r.scope || 'workspace',
      priority: SCOPE_PRIORITY[r.scope] ?? 2,
    }));
  }

  const resolvedCwd = path.resolve(cwd || process.cwd());
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const roots = [];

  // 1. Workspace roots
  for (const rel of ['.agents/skills', '.claude/skills']) {
    const full = path.join(resolvedCwd, rel);
    if (fs.existsSync(full)) {
      roots.push({ dir: full, scope: 'workspace', namespace: 'workspace', priority: SCOPE_PRIORITY.workspace });
    }
  }

  // 2. User-level roots
  for (const dir of [path.join(homeDir, '.agents', 'skills'), path.join(homeDir, '.gemini', 'config', 'skills')]) {
    if (fs.existsSync(dir)) {
      roots.push({ dir, scope: 'user', namespace: 'user', priority: SCOPE_PRIORITY.user });
    }
  }

  // 3. Installed user/marketplace plugins
  const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
  if (fs.existsSync(pluginsDir)) {
    const enabledOverrides = loadPluginDisabledMap(homeDir);
    let entries = [];
    try {
      entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    } catch {}
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const pluginDir = path.join(pluginsDir, entry.name);
      const pluginJson = readJsonSafe(path.join(pluginDir, 'plugin.json'), null);
      const explicitEnabled = enabledOverrides.get(entry.name);
      const isEnabled =
        explicitEnabled !== undefined ? explicitEnabled : !(pluginJson && pluginJson.disabled === true);
      if (!isEnabled) continue;

      const skillsDir = path.join(pluginDir, 'skills');
      if (!fs.existsSync(skillsDir)) continue;
      const ns = String(pluginJson?.name || entry.name).trim() || entry.name;
      roots.push({
        dir: skillsDir,
        scope: 'plugin',
        namespace: ns,
        priority: SCOPE_PRIORITY.plugin,
      });
    }
  }

  // 4. Builtin skills (lowest precedence; also addressable as builtin/<name>)
  const builtinDir = path.join(homeDir, '.gemini', 'antigravity', 'builtin', 'skills');
  if (fs.existsSync(builtinDir)) {
    roots.push({ dir: builtinDir, scope: 'builtin', namespace: 'builtin', priority: SCOPE_PRIORITY.builtin });
  }

  return roots;
}

/**
 * Discovers all readable SKILL.md entries across allowlisted roots.
 * Deduplicates symlinked identical SKILL.md files by realpath (highest priority wins).
 */
export function discoverSkills(cwd, options = {}) {
  const roots = getSkillSearchRoots(cwd, options);
  const seenSkillFiles = new Set();
  const discovered = [];

  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

      const skillDir = path.join(root.dir, entry.name);
      const skillFile = path.join(skillDir, 'SKILL.md');
      let stat;
      try {
        stat = fs.statSync(skillFile);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }

      const realSkillFile = safeRealpath(skillFile);
      if (seenSkillFiles.has(realSkillFile)) continue;
      seenSkillFiles.add(realSkillFile);

      let content = '';
      try {
        content = fs.readFileSync(skillFile, 'utf8');
      } catch {
        continue;
      }

      const fm = parseSkillFrontmatter(content);
      const name = fm.name || entry.name;
      const qualifiedName = `${root.namespace}/${name}`;
      const hasReferences = COMPANION_DIRS.some((sub) => fs.existsSync(path.join(skillDir, sub)));
      const hasScripts = fs.existsSync(path.join(skillDir, 'scripts'));

      discovered.push({
        name,
        dirName: entry.name,
        qualifiedName,
        namespace: root.namespace,
        scope: root.scope,
        priority: root.priority,
        dir: safeRealpath(skillDir),
        skillFile: realSkillFile,
        description: fm.description || '',
        bytes: Buffer.byteLength(content, 'utf8'),
        hasReferences,
        hasScripts,
      });
    }
  }

  return discovered.sort((a, b) => a.priority - b.priority || a.qualifiedName.localeCompare(b.qualifiedName));
}

export function validateSkillRef(ref) {
  const cleaned = String(ref || '').trim();
  if (!cleaned) throw new Error('Skill name must not be empty.');
  if (
    cleaned.includes('..') ||
    cleaned.includes('\\') ||
    cleaned.includes('\0') ||
    cleaned.startsWith('/') ||
    cleaned.startsWith('~') ||
    cleaned.includes(':') ||
    !VALID_REF_RE.test(cleaned)
  ) {
    throw new Error(
      `Invalid skill reference "${cleaned}". Use a skill name (e.g. "gemini-frontend-design") or qualified name (e.g. "demolab/gemini-frontend-design").`,
    );
  }
  return cleaned;
}

/**
 * Resolves an array of requested skill refs against allowlisted roots.
 * Precedence: exact qualifiedName -> highest scope tier by short name.
 * Fails closed with clear disambiguation if multiple namespaces match at the same tier.
 */
export function resolveSkills(cwd, refs = [], options = {}) {
  const list = Array.isArray(refs) ? refs : [];
  if (list.length === 0) return [];

  const allSkills = discoverSkills(cwd, options);
  const resolved = [];
  const seenQualified = new Set();

  for (const rawRef of list) {
    const ref = validateSkillRef(rawRef);
    const lower = ref.toLowerCase();

    let match = null;
    if (lower.includes('/')) {
      match =
        allSkills.find((s) => s.qualifiedName.toLowerCase() === lower) ||
        allSkills.find((s) => `${s.namespace}/${s.dirName}`.toLowerCase() === lower) ||
        null;
      if (!match) {
        const shortName = lower.split('/')[1];
        const similar = allSkills
          .filter((s) => s.name.toLowerCase() === shortName || s.dirName.toLowerCase() === shortName)
          .map((s) => s.qualifiedName);
        const hint = similar.length > 0 ? ` Did you mean: ${similar.join(', ')}?` : '';
        throw new Error(`Skill not found: "${ref}".${hint}`);
      }
    } else {
      const candidates = allSkills.filter(
        (s) => s.name.toLowerCase() === lower || s.dirName.toLowerCase() === lower,
      );
      if (candidates.length === 0) {
        const sample = allSkills.slice(0, 8).map((s) => s.qualifiedName).join(', ');
        throw new Error(
          `Skill not found: "${ref}".${sample ? ` Available skills include: ${sample}.` : ''}`,
        );
      }
      const bestPriority = Math.min(...candidates.map((c) => c.priority));
      const topTier = candidates.filter((c) => c.priority === bestPriority);
      if (topTier.length > 1) {
        const names = topTier.map((c) => c.qualifiedName).join(', ');
        throw new Error(
          `Ambiguous skill "${ref}" matched multiple sources (${names}). Specify the full qualified name.`,
        );
      }
      match = topTier[0];
    }

    if (!seenQualified.has(match.qualifiedName)) {
      seenQualified.add(match.qualifiedName);
      resolved.push(match);
    }
  }

  return resolved;
}

/**
 * Lightweight, non-blocking advisories for skills crossing into standalone terminal agents.
 */
export function inspectSkillAdvisories(skillMeta, skillMarkdown) {
  const advisories = [];
  const text = String(skillMarkdown || '');
  if (/(?:sidecar|customization):\/\//i.test(text)) {
    advisories.push('References Antigravity host UI links (sidecar:// or customization://) unavailable inside terminal panes.');
  }
  if (skillMeta.hasScripts) {
    advisories.push('Includes a scripts/ directory not copied into the prompt snapshot; follow markdown instructions or run workspace tools directly.');
  }
  return advisories;
}

function collectCompanionFiles(skillDirReal, maxExtraBytes) {
  const files = [];
  const skipped = [];
  let totalBytes = 0;

  function walk(absDir, relPrefix) {
    let entries = [];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = path.posix.join(relPrefix, entry.name);
      const realPath = safeRealpath(absPath);
      if (!isSubpath(skillDirReal, realPath)) {
        skipped.push(`${relPath} (outside skill directory)`);
        continue;
      }

      let st;
      try {
        st = fs.statSync(realPath);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        walk(realPath, relPath);
      } else if (st.isFile()) {
        if (st.size > MAX_SINGLE_FILE_BYTES) {
          skipped.push(`${relPath} (>${Math.round(MAX_SINGLE_FILE_BYTES / 1024)} KiB)`);
          continue;
        }
        if (totalBytes + st.size > maxExtraBytes) {
          skipped.push(`${relPath} (bundle cap reached)`);
          continue;
        }
        let buf;
        try {
          buf = fs.readFileSync(realPath);
        } catch {
          continue;
        }
        if (!isLikelyTextFile(buf)) {
          skipped.push(`${relPath} (binary asset)`);
          continue;
        }
        totalBytes += buf.length;
        files.push({ relPath, buf });
      }
    }
  }

  for (const sub of COMPANION_DIRS) {
    const absSub = path.join(skillDirReal, sub);
    if (!fs.existsSync(absSub)) continue;
    const realSub = safeRealpath(absSub);
    if (!isSubpath(skillDirReal, realSub)) continue;
    walk(realSub, sub);
  }

  return { files, skipped };
}

/**
 * Stages content-addressed pinned snapshots of resolved skills into
 * `<targetCwd>/.ac/handoffs/skills/<slug>-<hash>/` so sandboxed agents
 * (including Codex `-s workspace-write`/`read-only` and isolated Git worktrees)
 * can read the exact pinned version and its relative `references/` files.
 */
export function stagePinnedSkills(targetCwd, resolvedSkills = []) {
  if (!Array.isArray(resolvedSkills) || resolvedSkills.length === 0) return [];

  const resolvedTarget = path.resolve(targetCwd || process.cwd());
  const skillsBaseDir = path.join(resolvedTarget, '.ac', 'handoffs', 'skills');
  fs.mkdirSync(skillsBaseDir, { recursive: true });

  const staged = [];

  for (const skill of resolvedSkills) {
    const skillMdBuf = fs.readFileSync(skill.skillFile);
    const skillMdText = skillMdBuf.toString('utf8');
    const maxExtraBytes = Math.max(0, MAX_SKILL_BUNDLE_BYTES - skillMdBuf.length);
    const { files: companionFiles, skipped } = collectCompanionFiles(skill.dir, maxExtraBytes);

    const hasher = crypto.createHash('sha256');
    hasher.update('SKILL.md\0');
    hasher.update(skillMdBuf);
    for (const f of companionFiles) {
      hasher.update(`\0${f.relPath}\0`);
      hasher.update(f.buf);
    }
    const hash = hasher.digest('hex').slice(0, 10);
    const safeSlug = skill.qualifiedName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    const bundleDir = path.join(skillsBaseDir, `${safeSlug}-${hash}`);
    const stagedSkillPath = path.join(bundleDir, 'SKILL.md');
    const manifestPath = path.join(bundleDir, 'manifest.json');

    const advisories = inspectSkillAdvisories(skill, skillMdText);
    if (skipped.length > 0) {
      advisories.push(`Skipped ${skipped.length} companion file(s) outside text/size cap: ${skipped.slice(0, 3).join(', ')}.`);
    }

    const totalBytes = skillMdBuf.length + companionFiles.reduce((acc, f) => acc + f.buf.length, 0);
    const stagedRelFiles = ['SKILL.md', ...companionFiles.map((f) => f.relPath)];

    const reused = fs.existsSync(stagedSkillPath) && fs.existsSync(manifestPath);
    if (!reused) {
      fs.mkdirSync(bundleDir, { recursive: true });
      fs.writeFileSync(stagedSkillPath, skillMdBuf);
      for (const f of companionFiles) {
        const dest = path.join(bundleDir, ...f.relPath.split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.buf);
      }
      atomicWriteJson(
        manifestPath,
        {
          name: skill.name,
          qualifiedName: skill.qualifiedName,
          scope: skill.scope,
          sourcePath: skill.skillFile,
          hash,
          bytes: totalBytes,
          stagedFiles: stagedRelFiles,
          advisories,
          pinnedAt: new Date().toISOString(),
        },
        0o600,
      );
    }

    staged.push({
      name: skill.name,
      qualifiedName: skill.qualifiedName,
      scope: skill.scope,
      sourcePath: skill.skillFile,
      hash,
      bytes: totalBytes,
      reused,
      bundleDir,
      stagedSkillPath,
      stagedFiles: stagedRelFiles,
      advisories,
    });
  }

  return staged;
}

/**
 * Formats a concise pinned-skill instruction header for handoff prompts.
 * Use `compact: true` on repair rounds >= 2 to avoid repeating verbose guidance.
 */
export function buildSkillHandoffSection(stagedSkills = [], { compact = false } = {}) {
  if (!Array.isArray(stagedSkills) || stagedSkills.length === 0) return '';

  if (compact) {
    const refs = stagedSkills
      .map((s) => `- \`${s.qualifiedName}\` (\`${s.hash}\`): \`${s.stagedSkillPath}\``)
      .join('\n');
    return `## Pinned Skills (Reuse Existing Snapshots)\nContinue adhering to the pinned skill snapshots staged earlier:\n${refs}`;
  }

  const lines = [
    '## Pinned Skills (Read Before Executing)',
    'The orchestrator attached the following pinned Skill snapshot(s) inside this workspace.',
    'Read each `SKILL.md` (and any relative companion files inside its snapshot folder) before making changes.',
    'If a skill references a host-only tool unavailable in this terminal (such as `generate_image` or a built-in browser tool), follow its documented fallback guidance cleanly.',
    '',
  ];

  for (const s of stagedSkills) {
    const kb = (s.bytes / 1024).toFixed(1);
    const extraCount = Math.max(0, s.stagedFiles.length - 1);
    const extraLabel = extraCount > 0 ? `, +${extraCount} companion file(s)` : '';
    lines.push(`- **${s.qualifiedName}** (snapshot \`${s.hash}\`, ${kb} KiB${extraLabel}): \`${s.stagedSkillPath}\``);
    for (const note of s.advisories || []) {
      lines.push(`  - Note: ${note}`);
    }
  }

  return lines.join('\n');
}

/**
 * Resolves and stages pinned Skill snapshots for a standalone prompt (e.g. ac_rescue).
 * When `inlineSkillBody` is true (e.g. Codex `--worktree` creating a fresh sandboxed worktree),
 * embeds each pinned SKILL.md inline in addition to staging the auditable snapshot in cwd.
 */
export function attachPinnedSkillsToPrompt(
  cwd,
  prompt,
  skills = [],
  { inlineSkillBody = false, skillOptions = {} } = {},
) {
  if (!Array.isArray(skills) || skills.length === 0) {
    return { prompt: String(prompt || ''), pinnedSkills: [] };
  }
  const resolved = resolveSkills(cwd, skills, skillOptions);
  const pinnedSkills = stagePinnedSkills(cwd, resolved);
  const header = buildSkillHandoffSection(pinnedSkills);
  const blocks = [header];
  if (inlineSkillBody) {
    for (const s of pinnedSkills) {
      const body = fs.readFileSync(s.stagedSkillPath, 'utf8').trim();
      blocks.push(`\n<pinned-skill name="${s.qualifiedName}" hash="${s.hash}">\n${body}\n</pinned-skill>`);
    }
  }
  blocks.push(`\n## Task Instructions\n${String(prompt || '')}`);
  return { prompt: blocks.join('\n'), pinnedSkills };
}
