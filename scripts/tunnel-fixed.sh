#!/usr/bin/env bash
# 固定外网地址：Cloudflare 命名隧道（Named Tunnel）
#
# 前提：① 自己的域名 ② 免费 Cloudflare 账号 ③ 该域名的 DNS 托管在 Cloudflare 上。
# 一次配置后地址永久固定为 https://hub.你的域名 / https://dl.你的域名，
# 重启电脑、断网重连都不会变（这和 scripts/tunnel.sh 的临时隧道不同）。
#
#   bash scripts/tunnel-fixed.sh login     浏览器登录 Cloudflare 授权一次（需本人操作）
#   bash scripts/tunnel-fixed.sh init     创建隧道、生成 config.yml、建两条 DNS CNAME
#   bash scripts/tunnel-fixed.sh start    后台常驻运行，并写固定地址给工具台内嵌面板
#   bash scripts/tunnel-fixed.sh stop     停止
#   bash scripts/tunnel-fixed.sh status   查看配置 / 授权 / 运行状态
#
# 域名在 .env 里配：TUNNEL_DOMAIN=example.com
# 可选覆盖：TUNNEL_NAME / HUB_HOSTNAME / DL_HOSTNAME
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [ -f "$ROOT/.env" ]; then set -a; . "$ROOT/.env"; set +a; fi

CF="$ROOT/bin/cloudflared"
[ -x "$CF" ] || CF="$(command -v cloudflared || true)"
[ -n "$CF" ] || { echo "缺少 cloudflared：放到 $ROOT/bin/ 或自行安装" >&2; exit 1; }

CF_DIR="${HOME}/.cloudflared"
CERT="$CF_DIR/cert.pem"
STATE="$ROOT/.dev-data/tunnel-fixed"
CONFIG="$STATE/config.yml"
LOG="$STATE/run.log"
PID="$STATE/run.pid"
IDFILE="$STATE/tunnel.id"
HUB_URL_FILE="$ROOT/.dev-data/tunnel-hub-url"
DL_URL_FILE="$ROOT/.dev-data/tunnel-dl-url"

DOMAIN="${TUNNEL_DOMAIN:-}"
NAME="${TUNNEL_NAME:-video-hub}"
HUB_HOST="${HUB_HOSTNAME:-${DOMAIN:+hub.$DOMAIN}}"
DL_HOST="${DL_HOSTNAME:-${DOMAIN:+dl.$DOMAIN}}"
WWW_HOST="${WWW_HOSTNAME:-${DOMAIN:+www.$DOMAIN}}"
HUB_PORT_N="${HUB_PORT:-3100}"
DL_PORT_N="${PORT:-3000}"
UUID_RE='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

mkdir -p "$STATE"

require_domain() {
  if [ -z "$DOMAIN" ]; then
    echo "还没配域名。在 .env 里加一行（去掉 #）：" >&2
    echo "  TUNNEL_DOMAIN=example.com" >&2
    echo "默认 hostname：hub.example.com / dl.example.com，可用 HUB_HOSTNAME / DL_HOSTNAME 覆盖。" >&2
    exit 1
  fi
}

# 建隧道前先确认权威 DNS 真的在 Cloudflare：否则 route dns 建的记录不生效，
# 固定地址会一直打不开，且错误很难排查。
require_ns() {
  local ns
  # 用公共 DNS 查，避免本机递归还缓存着注册商的旧 NS（TTL 通常 600s）造成误判
  ns="$(dig @1.1.1.1 +short NS "$DOMAIN" 2>/dev/null | tr '\n' ' ')"
  [ -z "$(printf '%s' "$ns" | tr -d ' ')" ] && ns="$(dig +short NS "$DOMAIN" 2>/dev/null | tr '\n' ' ')"
  if ! printf '%s' "$ns" | grep -qi 'ns\.cloudflare\.com'; then
    echo "域名 NS 还没切到 Cloudflare（当前：${ns:-查不到}）。" >&2
    echo "请先在注册商处把 DNS 服务器改成 Cloudflare 给的两个 NS，等后台状态 Active 再跑 init。" >&2
    exit 1
  fi
}

case "${1:-status}" in
  collect)
    # cloudflared 拉不到证书时会让浏览器直接下载；用这个子命令把下载件收进 ~/.cloudflared
    for f in "$HOME/Downloads/cert.pem" "$HOME/Downloads/cert (1).pem" "$HOME/Desktop/cert.pem"; do
      if [ -f "$f" ]; then mkdir -p "$CF_DIR"; cp "$f" "$CERT"; echo "已从 $f 收取证书到 ${CERT}"; exit 0; fi
    done
    echo "没找到浏览器下载的 cert.pem（已找 ~/Downloads 与 ~/Desktop）" >&2; exit 1
    ;;

  login)
    if [ -f "$CERT" ]; then echo "已经授权过了：${CERT}"; exit 0; fi
    echo "即将打开浏览器：登录 Cloudflare → 选择你的域名 → 授权。"
    echo "授权成功后会生成 ${CERT}（这一步必须你本人点，脚本无法代劳）。"
    "$CF" tunnel login || true
    # 国内网络下 cloudflared 常拉不到证书，会改成让浏览器直接下载；自动把下载件收进来
    if [ ! -f "$CERT" ]; then
      for f in "$HOME/Downloads/cert.pem" "$HOME/Downloads/cert (1).pem" "$HOME/Desktop/cert.pem"; do
        if [ -f "$f" ]; then mkdir -p "$CF_DIR"; cp "$f" "$CERT"; echo "已从 $f 收取证书"; break; fi
      done
    fi
    if [ -f "$CERT" ]; then
      echo "授权完成：${CERT}"
    else
      echo "授权未完成。请在浏览器里打开上面的链接完成授权；" >&2
      echo "若浏览器下载了 cert.pem，放到 ~/Downloads/ 下，再跑一次 login 即可收取。" >&2
      exit 1
    fi
    ;;

  init)
    require_domain
    require_ns
    [ -f "$CERT" ] || { echo "尚未授权，先跑：bash scripts/tunnel-fixed.sh login" >&2; exit 1; }

    UUID="$(cat "$IDFILE" 2>/dev/null || true)"
    if [ -z "$UUID" ]; then
      if OUT="$("$CF" tunnel create "$NAME" 2>&1)"; then
        echo "$OUT"
        UUID="$(printf '%s\n' "$OUT" | grep -oE "$UUID_RE" | head -1 || true)"
      else
        # 同名隧道已存在时 create 会失败，从列表里取回 UUID 复用
        printf '%s\n' "$OUT" >&2
        LIST="$("$CF" tunnel list 2>&1 || true)"
        UUID="$(printf '%s\n' "$LIST" | awk -v n="$NAME" '$2==n {print $1; exit}')"
      fi
    fi
    [ -n "$UUID" ] || { echo "拿不到隧道 UUID，检查 cloudflared tunnel list 输出" >&2; exit 1; }
    printf '%s\n' "$UUID" > "$IDFILE"

    CRED="$CF_DIR/$UUID.json"
    [ -f "$CRED" ] || { echo "找不到隧道凭证 $CRED" >&2; exit 1; }

    # 下载页有 Origin 校验，保留原始 Host 让同源判断也能通过（白名单是另一重保险）。
    cat > "$CONFIG" <<YAML
tunnel: $UUID
credentials-file: $CRED
# 国内网络 UDP/QUIC 常被拦，强制走 TCP 443 的 HTTP/2
protocol: http2
ingress:
  - hostname: $HUB_HOST
    service: http://127.0.0.1:$HUB_PORT_N
  - hostname: $WWW_HOST
    service: http://127.0.0.1:$HUB_PORT_N
  - hostname: $DL_HOST
    service: http://127.0.0.1:$DL_PORT_N
    originRequest:
      httpHostHeader: $DL_HOST
  - service: http_status:404
YAML

    for h in "$HUB_HOST" "$WWW_HOST" "$DL_HOST"; do
      if ! "$CF" tunnel route dns "$NAME" "$h" 2>&1; then
        echo "（$h 的 CNAME 可能已存在，继续）"
      fi
    done

    echo "配置已生成：$CONFIG"
    echo "固定地址：https://$HUB_HOST  /  https://$DL_HOST"
    echo "把 .env 里下面两行取消注释并改成实际域名，然后重启工具台："
    echo "  HUB_WUJIE_PUBLIC_URL=https://$DL_HOST"
    echo "  WUJIE_ALLOWED_ORIGINS=https://$HUB_HOST,https://$DL_HOST"
    ;;

  start)
    require_domain
    [ -f "$CONFIG" ] || { echo "先跑：bash scripts/tunnel-fixed.sh init" >&2; exit 1; }
    for p in "$HUB_PORT_N" "$DL_PORT_N"; do
      curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:$p/" || {
        echo "本地服务 $p 没起来，先跑：bash scripts/start.sh" >&2; exit 1;
      }
    done

    if [ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; then
      echo "命名隧道已在运行 (PID $(cat "$PID"))"
    else
      nohup "$CF" tunnel --config "$CONFIG" --protocol http2 --no-autoupdate run "$NAME" > "$LOG" 2>&1 &
      echo $! > "$PID"
      sleep 3
      if ! kill -0 "$(cat "$PID")" 2>/dev/null; then
        rm -f "$PID"; echo "启动失败，日志末尾：" >&2; tail -20 "$LOG" >&2; exit 1
      fi
    fi

    # 复用临时隧道的地址文件：工具台内嵌下载面板 / publicUrl 会自动指向固定域名
    printf '%s\n' "https://$HUB_HOST" > "$HUB_URL_FILE"
    printf '%s\n' "https://$DL_HOST" > "$DL_URL_FILE"
    echo "=== 固定地址已生效（重启也不会变）==="
    echo "  工具台  https://$HUB_HOST"
    echo "  下载页  https://$DL_HOST"
    echo "  已写入 .dev-data/tunnel-{hub,dl}-url，工具台内嵌面板自动跟随"
    echo "临时隧道若还在跑，可用 bash scripts/tunnel.sh stop 停掉（不影响固定地址）。"
    ;;

  stop)
    if [ -f "$PID" ]; then
      kill "$(cat "$PID")" 2>/dev/null || true
      rm -f "$PID"
      echo "命名隧道已停止"
    else
      echo "没有在运行的命名隧道"
    fi
    rm -f "$HUB_URL_FILE" "$DL_URL_FILE"
    ;;

  status)
    echo "=== 固定隧道配置 ==="
    echo "  域名      : ${DOMAIN:-(未配置：.env 里加 TUNNEL_DOMAIN=)}"
    echo "  工具台    : ${HUB_HOST:+https://$HUB_HOST}"
    echo "  下载页    : ${DL_HOST:+https://$DL_HOST}"
    echo "  授权证书  : $([ -f "$CERT" ] && echo 已授权 || echo 未授权)"
    echo "  配置文件  : $([ -f "$CONFIG" ] && echo 已生成 || echo 未生成)"
    echo "  运行状态  : $([ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null && echo 运行中 || echo 未运行)"
    echo "=== 当前生效的外部地址（工具台内嵌面板用）==="
    echo "  工具台  $(cat "$HUB_URL_FILE" 2>/dev/null || echo '(无)')"
    echo "  下载页  $(cat "$DL_URL_FILE" 2>/dev/null || echo '(无)')"
    ;;

  *)
    echo "用法：bash scripts/tunnel-fixed.sh {login|collect|init|start|stop|status}" >&2
    exit 1
    ;;
esac
