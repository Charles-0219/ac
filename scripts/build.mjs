#!/usr/bin/env node
/**
 * Builds self-contained offline assets for plugins/ac/ using esbuild:
 *  1. plugins/ac/sidecars/ac_panel/main.mjs      (bundled daemon incl. @xterm/headless + addon-serialize)
 *  2. plugins/ac/sidecars/ac_panel/public/*      (Aux Pane Sidecar UI: index.html + app.js + app.css)
 *  3. plugins/ac/runtime/ui/global-app.html      (single-file <1 MiB Global MCP App HTML)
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
  const publicDir = path.join(PLUGIN_ROOT, 'sidecars', 'ac_panel', 'public');
  const runtimeUiDir = path.join(PLUGIN_ROOT, 'runtime', 'ui');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(runtimeUiDir, { recursive: true });

  // 1. Bundle Persistent Sidecar + Daemon (bundles @xterm/headless & addon-serialize; leaves sidecar_sdk external)
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'daemon', 'server.mjs')],
    outfile: path.join(PLUGIN_ROOT, 'sidecars', 'ac_panel', 'main.mjs'),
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
    ['src/daemon/lib/orchestrator.mjs', 'plugins/ac/runtime/lib/orchestrator.mjs'],
    ['src/daemon/lib/daemon-client.mjs', 'plugins/ac/runtime/lib/daemon-client.mjs'],
  ];

  fs.mkdirSync(path.join(PLUGIN_ROOT, 'runtime', 'lib'), { recursive: true });
  for (const [srcRel, dstRel] of runtimeLibEntries) {
    fs.copyFileSync(path.join(ROOT, srcRel), path.join(ROOT, dstRel));
  }

  // 3. Bundle UI JS (includes @xterm/xterm, addons, and @modelcontextprotocol/ext-apps)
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

  // Write Aux Pane Sidecar static assets
  fs.writeFileSync(path.join(publicDir, 'app.js'), uiJsCode, 'utf8');
  fs.writeFileSync(path.join(publicDir, 'app.css'), combinedCss, 'utf8');

  const sidecarHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AC — Antigravity + Codex + Claude</title>
  <script src="/preload.js"></script>
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <div id="ac-root"></div>
  <script src="/app.js"></script>
</body>
</html>
`;
  fs.writeFileSync(path.join(publicDir, 'index.html'), sidecarHtml, 'utf8');

  // Write single-file Global MCP App HTML (<1 MiB, zero external scripts/CSS)
  const safeInlineJs = uiJsCode.replace(/<\/script/gi, '<\\/script');
  const safeInlineCss = combinedCss.replace(/<\/style/gi, '<\\/style');
  const globalAppHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AC — Antigravity + Codex + Claude</title>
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

  const daemonSizeKb = (fs.statSync(path.join(PLUGIN_ROOT, 'sidecars', 'ac_panel', 'main.mjs')).size / 1024).toFixed(1);
  const globalSizeKb = (fs.statSync(globalHtmlPath).size / 1024).toFixed(1);
  console.log(`[AC build] OK — daemon: ${daemonSizeKb} KiB, global-app.html: ${globalSizeKb} KiB`);
}

buildAll().catch((err) => {
  console.error('[AC build] Failed:', err);
  process.exit(1);
});
