#!/usr/bin/env bash
# 内网穿透：给两个本地服务各开一条 Cloudflare 临时隧道（HTTPS，无需账号、无需域名、无需公网 IP）。
#   bash scripts/tunnel.sh          启动并打印两个外网地址（保持前台运行，Ctrl+C 结束）
#   bash scripts/tunnel.sh stop     停止隧道
#   bash scripts/tunnel.sh status   查看当前外网地址
# 注意：临时隧道地址每次重启都会变；长期固定地址需要自己的域名 + 命名隧道。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [ -f "$ROOT/.env" ]; then set -a; . "$ROOT/.env"; set +a; fi

CF="$ROOT/bin/cloudflared"
[ -x "$CF" ] || CF="$(command -v cloudflared || true)"
[ -n "$CF" ] || { echo "缺少 cloudflared：放到 $ROOT/bin/ 或自行安装" >&2; exit 1; }

STATE="$ROOT/.dev-data/tunnel"
mkdir -p "$STATE"
HUB_LOG="$STATE/hub.log"; DL_LOG="$STATE/dl.log"
HUB_PID="$STATE/hub.pid"; DL_PID="$STATE/dl.pid"
HUB_URL="$ROOT/.dev-data/tunnel-hub-url"; DL_URL="$ROOT/.dev-data/tunnel-dl-url"

stop() {
  for p in "$HUB_PID" "$DL_PID"; do
    if [ -f "$p" ]; then kill "$(cat "$p")" 2>/dev/null || true; rm -f "$p"; fi
  done
  rm -f "$HUB_URL" "$DL_URL"
  echo "隧道已停止"
}
show() {
  echo "工具台  : $(cat "$HUB_URL" 2>/dev/null || echo '(无)')"
  echo "下载页  : $(cat "$DL_URL" 2>/dev/null || echo '(无)')"
}
case "${1:-start}" in
  stop) stop; exit 0 ;;
  status) show; exit 0 ;;
esac

if [ -f "$HUB_PID" ] && kill -0 "$(cat "$HUB_PID")" 2>/dev/null; then
  echo "隧道已在运行："; show; exit 0
fi

HUB_PORT_N="${HUB_PORT:-3100}"; DL_PORT_N="${PORT:-3000}"
for port in "$HUB_PORT_N" "$DL_PORT_N"; do
  if ! curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:$port/"; then
    echo "本地服务 $port 没起来，先运行：bash scripts/start.sh" >&2; exit 1
  fi
done

url_of() { grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$1" 2>/dev/null | head -1 || true; }
# 逐条建隧道并重试：国内网络 UDP/QUIC 常被拦，强制走 http2(TCP 443)；
# 同时开两条容易触发 Cloudflare 429 限流，所以等第一条拿到地址再开第二条。
start_one() {
  local name="$1" port="$2" log="$3" pid="$4" urlfile="$5"
  for attempt in 1 2 3; do
    : > "$log"
    "$CF" tunnel --url "http://127.0.0.1:$port" --protocol http2 --no-autoupdate > "$log" 2>&1 &
    echo $! > "$pid"
    for _ in $(seq 1 45); do
      local u
      u="$(url_of "$log")"
      if [ -n "$u" ]; then printf '%s\n' "$u" > "$urlfile"; return 0; fi
      kill -0 "$(cat "$pid")" 2>/dev/null || break
      sleep 1
    done
    kill "$(cat "$pid")" 2>/dev/null || true
    echo "[$name] 第 $attempt 次没连上，重试…"
    sleep 3
  done
  rm -f "$urlfile" "$pid"
  grep -iE 'error|failed|429|ERR' "$log" 2>/dev/null | head -5 || true
  return 1
}
start_one "工具台" "$HUB_PORT_N" "$HUB_LOG" "$HUB_PID" "$HUB_URL" || true
start_one "下载页" "$DL_PORT_N" "$DL_LOG" "$DL_PID" "$DL_URL" || true

echo "=== 外部访问地址（HTTPS，可直接发给别人）==="
show
if [ ! -f "$HUB_URL" ] || [ ! -f "$DL_URL" ]; then
  echo "有隧道没连上，日志："; grep -iE 'error|failed|429|unable|ERR' "$HUB_LOG" "$DL_LOG" 2>/dev/null | head -20 || true
fi
echo "地址每次重启都会变。停止：bash scripts/tunnel.sh stop"
echo "保持本窗口开启（或让脚本在后台运行），关闭即断开。"

# 等住两条隧道进程，避免脚本退出把子进程带走
wait
