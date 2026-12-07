#!/usr/bin/env bash
# SQLite 跨盘备份：SSD/db → HDD/backup。可挂 launchd 每天跑。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$ROOT/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
node scripts/backup-db.js
