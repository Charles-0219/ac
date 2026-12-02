#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_SRC="${ROOT_DIR}/plugins/ac"
TARGET_DIR="${HOME}/.gemini/config/plugins/ac"

if [ -d "${ROOT_DIR}/node_modules/esbuild" ]; then
  echo "[AC install] Rebuilding offline plugin bundle..."
  (cd "${ROOT_DIR}" && node scripts/build.mjs)
else
  echo "[AC install] Using prebuilt offline plugin bundle in plugins/ac/..."
fi

if command -v agy >/dev/null 2>&1; then
  echo "[AC install] Validating plugin with agy plugin validate --strict..."
  agy plugin validate --strict "${PLUGIN_SRC}"
fi

echo "[AC install] Installing plugins/ac -> ${TARGET_DIR}"
mkdir -p "$(dirname "${TARGET_DIR}")"
rm -rf "${TARGET_DIR}"
cp -R "${PLUGIN_SRC}" "${TARGET_DIR}"
chmod +x "${TARGET_DIR}/runtime/pty_bridge.py" "${TARGET_DIR}/runtime/mcp-server.mjs" "${TARGET_DIR}/runtime/cli.mjs"

echo "[AC install] Installed successfully!"
echo "Manage in Antigravity Customizations: customization://ac"
if command -v agy >/dev/null 2>&1; then
  agy plugin list --json | node -e "
    const raw = require('fs').readFileSync(0, 'utf8');
    const list = JSON.parse(raw);
    const ac = list.find(p => p.name === 'ac');
    console.log(ac ? '[AC install] Verified in agy plugin list: ' + JSON.stringify({ name: ac.name, enabled: ac.enabled, skills: ac.skills?.length, mcpServers: ac.mcpServers }) : '[AC install] Plugin copied; reload Antigravity if not immediately visible.');
  "
fi
