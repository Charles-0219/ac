#!/usr/bin/env bash
set -euo pipefail

TARGET_DIR="${HOME}/.gemini/config/plugins/ac"
if [ -d "${TARGET_DIR}" ]; then
  rm -rf "${TARGET_DIR}"
  echo "[AC uninstall] Removed ${TARGET_DIR}."
else
  echo "[AC uninstall] Nothing installed at ${TARGET_DIR}."
fi
echo "Note: Persistent data in ~/.ac-codex or Antigravity PLUGIN_DATA was preserved."
