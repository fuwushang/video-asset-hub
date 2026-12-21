#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("需要 Node.js 22 或更新版本")'
python_cmd="${WUJIE_SETUP_PYTHON:-python3}"
"$python_cmd" -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm ci --prefix work
if [[ "${WUJIE_SKIP_CHROMIUM_INSTALL:-0}" != 1 ]]; then
  PLAYWRIGHT_BROWSERS_PATH="$PWD/.browsers" ./work/node_modules/.bin/playwright install chromium
fi
