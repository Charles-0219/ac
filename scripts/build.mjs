#!/usr/bin/env node
/**
 * Builds self-contained offline assets for plugins/ac/ using esbuild:
 *  1. plugins/ac/runtime/daemon.mjs          (bundled persistent PTY daemon incl. @xterm/headless + addon-serialize)
 *  2. plugins/ac/runtime/lib/*.mjs           (zero-dependency runtime helper modules)
 *  3. plugins/ac/runtime/ui/global-app.html  (single-file <1 MiB unified MCP App HTML for Global + Aux Pane)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_ROOT = path.join(ROOT, 'plugins', 'ac');

async function buildAll() {
  const runtimeUiDir = path.join(PLUGIN_ROOT, 'runtime', 'ui');
  fs.mkdirSync(runtimeUiDir, { recursive: true });

  // Remove legacy duplicate sidecar UI directory if present (unified MCP App owns both Global + Aux Pane)
  const legacySidecarsDir = path.join(PLUGIN_ROOT, 'sidecars');
  if (fs.existsSync(legacySidecarsDir)) {
    fs.rmSync(legacySidecarsDir, { recursive: true, force: true });
  }

  // 1. Bundle Persistent PTY Daemon (bundles @xterm/headless & addon-serialize; leaves optional sidecar_sdk external)
  const daemonOutPath = path.join(PLUGIN_ROOT, 'runtime', 'daemon.mjs');
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'daemon', 'server.mjs')],
    outfile: daemonOutPath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    external: ['sidecar_sdk'],
    banner: {
      js: `import { createRequire as __acCreateRequire } from 'node:module'; const require = __acCreateRequire(import.meta.url);`,
    },
    minify: false,
    sourcemap: false,
  });

  // 2. Bundle shared daemon-client + orchestrator + runners + hooks runtime libraries (zero node_modules at runtime!)
  const runtimeLibEntries = [
    ['src/daemon/lib/state.mjs', 'plugins/ac/runtime/lib/state.mjs'],
    ['src/daemon/lib/env-auth.mjs', 'plugins/ac/runtime/lib/env-auth.mjs'],
    ['src/daemon/lib/git.mjs', 'plugins/ac/runtime/lib/git.mjs'],
    ['src/daemon/lib/prompts.mjs', 'plugins/ac/runtime/lib/prompts.mjs'],
    ['src/daemon/lib/transcripts.mjs', 'plugins/ac/runtime/lib/transcripts.mjs'],
    ['src/daemon/lib/runners.mjs', 'plugins/ac/runtime/lib/runners.mjs'],
    ['src/daemon/lib/jobs.mjs', 'plugins/ac/runtime/lib/jobs.mjs'],
    ['src/daemon/lib/skills.mjs', 'plugins/ac/runtime/lib/skills.mjs'],
    ['src/daemon/lib/orchestrator.mjs', 'plugins/ac/runtime/lib/orchestrator.mjs'],
    ['src/daemon/lib/daemon-client.mjs', 'plugins/ac/runtime/lib/daemon-client.mjs'],
    ['src/daemon/lib/codex-app-server.mjs', 'plugins/ac/runtime/lib/codex-app-server.mjs'],
    ['src/daemon/lib/monitor-store.mjs', 'plugins/ac/runtime/lib/monitor-store.mjs'],
    ['src/daemon/lib/dispatch-controller.mjs', 'plugins/ac/runtime/lib/dispatch-controller.mjs'],
  ];

  fs.mkdirSync(path.join(PLUGIN_ROOT, 'runtime', 'lib'), { recursive: true });
  for (const [srcRel, dstRel] of runtimeLibEntries) {
    fs.copyFileSync(path.join(ROOT, srcRel), path.join(ROOT, dstRel));
  }

  // 3. Bundle Unified MCP App UI JS (includes @xterm/xterm, addons, and @modelcontextprotocol/ext-apps)
  const uiJsResult = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'ui', 'app.mjs')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['chrome120', 'safari17'],
    minify: true,
    write: false,
  });
  const uiJsCode = uiJsResult.outputFiles[0].text;

  // Merge @xterm/xterm CSS + custom AC BSP CSS
  const xtermCssPath = path.join(ROOT, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css');
  const xtermCss = fs.existsSync(xtermCssPath) ? fs.readFileSync(xtermCssPath, 'utf8') : '';
  const customCss = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'styles.css'), 'utf8');
  const combinedCss = `${xtermCss}\n${customCss}`;

  // Write single-file Unified MCP App HTML (<1 MiB, zero external scripts/CSS)
  const safeInlineJs = uiJsCode.replace(/<\/script/gi, '<\\/script');
  const safeInlineCss = combinedCss.replace(/<\/style/gi, '<\\/style');
  const globalAppHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AC Workbench — Antigravity + Codex + Claude</title>
  <style>${safeInlineCss}</style>
</head>
<body>
  <div id="ac-root"></div>
  <script>${safeInlineJs}</script>
</body>
</html>
`;
  const globalHtmlPath = path.join(runtimeUiDir, 'global-app.html');
  fs.writeFileSync(globalHtmlPath, globalAppHtml, 'utf8');

  const daemonSizeKb = (fs.statSync(daemonOutPath).size / 1024).toFixed(1);
  const globalSizeKb = (fs.statSync(globalHtmlPath).size / 1024).toFixed(1);
  console.log(`[AC build] OK — daemon: ${daemonSizeKb} KiB, global-app.html: ${globalSizeKb} KiB`);
}

buildAll().catch((err) => {
  console.error('[AC build] Failed:', err);
  process.exit(1);
});
