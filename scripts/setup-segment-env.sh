#!/usr/bin/env bash
# 重建自动切片打标所需的 Python 环境（换机器时跑一次）。
# 相比技能包自带的 setup_env.sh，这里跳过 static-ffmpeg 下载：
# 切片脚本用的是工程 bin/ffmpeg 与 bin/ffprobe，无需再装一份。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SKILL="$ROOT/vendor/commerce-video-diagnosis"
UV="${UV_BIN:-uv}"
command -v "$UV" >/dev/null 2>&1 || { echo "缺少 uv，请先安装：curl -LsSf https://astral.sh/uv/install.sh | sh" >&2; exit 1; }
[ -f "$ROOT/bin/ffmpeg" ] && [ -f "$ROOT/bin/ffprobe" ] || { echo "缺少 bin/ffmpeg 或 bin/ffprobe" >&2; exit 1; }

echo "创建 Python 3.12 环境…"
"$UV" venv --python 3.12 "$SKILL/.venv"
echo "安装依赖（pydantic 1.x / opencv / PyYAML / requests）…"
"$UV" pip install --python "$SKILL/.venv/bin/python" -r "$SKILL/requirements.txt"
echo "验证…"
(cd "$SKILL" && .venv/bin/python -m pytest tests/test_public_release_smoke.py -q)
echo "完成。重启服务后，下载完成即会自动切片打标：bash scripts/start.sh"
