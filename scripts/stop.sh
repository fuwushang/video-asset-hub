#!/usr/bin/env bash
# 停止素材下载页 + 素材工具台。拔外置盘前必须先跑这个脚本。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
stop_pid() {
  local file="$1" label="$2"
  if [ -f "$file" ]; then
    local pid; pid="$(cat "$file")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" && echo "已停止$label (PID $pid)"
      for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    else
      echo "$label 已不在运行 (PID $pid)"
    fi
    rm -f "$file"
  fi
}
stop_pid "$ROOT/.wujie.pid" "素材下载页"
stop_pid "$ROOT/.hub.pid" "素材工具台"

# 固定命名隧道（若已配置并在运行）；不动 tunnel-*-url，避免影响临时隧道
FIXED_PID="$ROOT/.dev-data/tunnel-fixed/run.pid"
if [ -f "$FIXED_PID" ]; then
  p="$(cat "$FIXED_PID")"
  if kill -0 "$p" 2>/dev/null; then kill "$p" && echo "已停止固定命名隧道 (PID $p)"; fi
  rm -f "$FIXED_PID"
fi
