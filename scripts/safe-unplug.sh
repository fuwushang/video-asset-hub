#!/usr/bin/env bash
# 安全拔盘：先停服务，再卸载两卷。部署机（Mac mini）用；开发机的模拟目录不会真的卸载。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
bash "$ROOT/scripts/stop.sh"
if [ "${HUB_WAIT_VOLUMES:-0}" = "1" ]; then
  for v in /Volumes/HubSSD /Volumes/HubHDD; do
    if [ -d "$v" ]; then diskutil unmount "$v" || true; fi
  done
else
  echo "开发机模式：没有真实外接卷，跳过卸载。现在可以安全停止/移除模拟目录。"
fi
echo "安全：服务已停止，数据库 WAL 已落盘。"
