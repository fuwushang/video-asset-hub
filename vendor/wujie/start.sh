#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.browsers"
export WUJIE_PYTHON="${WUJIE_PYTHON:-$PWD/.venv/bin/python}"
if [[ ! -x "$WUJIE_PYTHON" || ! -f work/node_modules/playwright/package.json ]]; then
  printf '%s\n' '运行依赖缺失，请先执行 bash setup.sh。' >&2
  exit 1
fi
exec node wujie/server.mjs
