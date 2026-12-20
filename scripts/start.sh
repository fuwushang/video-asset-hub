#!/usr/bin/env bash
# 同时启动两个服务：
#   3000  素材下载页（无界风格）：商品 ID + 视频链接 → 外置 HDD → 自动切片打 TAG
#   3100  素材工具台：成片入库 → 挑段裁切 → 打标 → 组合 → 出片
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$ROOT/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
# shell 也需要 .env 里的路径；Node 侧由 dotenv 自己读
if [ -f "$ROOT/.env" ]; then set -a; . "$ROOT/.env"; set +a; fi

export HUB_HDD_ROOT="${HUB_HDD_ROOT:-/Volumes/HDD}"
export HUB_SSD_ROOT="${HUB_SSD_ROOT:-$ROOT/.dev-data/ssd}"
HDD_ROOT="$HUB_HDD_ROOT"
SSD_ROOT="$HUB_SSD_ROOT"
DOWNLOAD_PORT="${PORT:-3000}"

# 外置盘必须真的挂载，避免拔盘后下载落到内置盘
for vol_dir in "$HDD_ROOT" "$SSD_ROOT"; do
  case "$vol_dir" in
    /Volumes/*) mount | grep -q " on $vol_dir " || { echo "外置盘未挂载，拒绝启动：$vol_dir" >&2; exit 1; } ;;
  esac
done
mkdir -p "$HDD_ROOT/raw/.data" "$HDD_ROOT/clips" "$HDD_ROOT/output" "$SSD_ROOT/db"

if [ ! -x "$ROOT/vendor/wujie/.venv/bin/python" ]; then
  echo "依赖未安装，请先运行：cd vendor/wujie && bash setup.sh" >&2
  exit 1
fi

# ① 下载服务（3000）——用后台子进程启动，PID 文件记 node 进程本身
(
  cd "$ROOT/vendor/wujie"
  export PORT="$DOWNLOAD_PORT"
  # 队列 / 任务状态等元数据放内盘 SSD：外置卷对 node 进程的 rename 覆盖会返回 EPERM，
  # 导致下载服务启动即崩。视频成品仍由 WUJIE_OUTPUT_DIR 落到外置 HDD，不占用内置盘。
  export WUJIE_DATA_DIR="$SSD_ROOT/wujie-data"
  export WUJIE_OUTPUT_DIR="$HDD_ROOT/raw"
  export WUJIE_PYTHON="$ROOT/vendor/wujie/.venv/bin/python"
  export PLAYWRIGHT_BROWSERS_PATH="$ROOT/vendor/wujie/.browsers"
  if [ -z "${CHROME_PATH:-}" ] && [ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]; then
    export CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  fi
  exec node wujie/server.mjs
) >"$ROOT/.wujie.log" 2>&1 &
echo $! > "$ROOT/.wujie.pid"
echo "素材下载页启动中… http://localhost:$DOWNLOAD_PORT"

# ② 工具台（3100）——同样后台启动，PID 文件记 node 进程本身
node server/index.js >"$ROOT/.hub.log" 2>&1 &
echo $! > "$ROOT/.hub.pid"
echo "素材工具台启动中… http://localhost:${HUB_PORT:-3100}"

# 等两个端口真的监听起来，再做后续动作
for p in "$DOWNLOAD_PORT" "${HUB_PORT:-3100}"; do
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:$p/"; then break; fi
    sleep 0.5
  done
done
echo "两个服务已在后台运行；停止请用 bash scripts/stop.sh"

# ③ 固定外网地址（可选）：配了 TUNNEL_DOMAIN 且已完成授权 + init 才自动拉起。
#    失败只告警，不影响本地服务；未配置时完全不触发，临时隧道照常可用。
if [ -n "${TUNNEL_DOMAIN:-}" ] && [ -f "$HOME/.cloudflared/cert.pem" ] && [ -f "$ROOT/.dev-data/tunnel-fixed/config.yml" ]; then
  bash "$ROOT/scripts/tunnel-fixed.sh" start || echo "固定隧道启动失败，可手动重试：bash scripts/tunnel-fixed.sh start" >&2
fi
