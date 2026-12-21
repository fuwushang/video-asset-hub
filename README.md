# video-asset-hub — Agent 完整部署与接入指南

> **本文档面向在新电脑上克隆本仓库的 AI Agent 与开发人员。**
> 本项目采用**统一完整部署流程（不再区分最小/完整两种模式，要装就全部装齐）**。遇到需要使用者指定路径或提供账号认证的环节，文内明确标注了 **`[ASK USER]`**，请**暂停并询问使用者**，切勿擅自跳过或猜测。

---

## 0. 项目组成

`video-asset-hub` 是视频素材下载、自动切片打标与内容库管理服务：

- **下载服务（`vendor/wujie`，默认端口 `3000`）**：负责通过视频链接抓取下载原视频（**源码已随仓库提供，首次部署执行 `setup.sh` 安装运行依赖**）。
- **素材工具台 / 内容库（`server/index.js`，默认端口 `3100`）**：Node.js `>=20` + Express + SQLite `better-sqlite3` + 原生前端 `web/`，提供：
  - 内容库 v3.0 接口：`/api/hub-contract/*`（表结构在 `migrations/004_hub_contract_v3.sql`）
  - 素材库 / 裁切 / 组合 / 出片：`/api/auto-clips`、`/api/clips`、`/api/compositions`、`/api/tag-library`
  - 认证与管理：`/api/auth/*`、`/api/admin/*`、`/api/audit`
- **切片与打标脚本**：`scripts/auto-segment-tag.py`、`scripts/hec_classify.py`、`scripts/local_asr.py`
- **可选扩展组件**（按需配置）：
  - VLM API（`scripts/hec_classify.py`）
  - 本地离线 ASR（`vendor/whisper.cpp`）
  - CodeBuddy CLI + Montage SOP（`server/routes/videogen.js` / `server/videogen-runner.js`）
  - Cloudflare Tunnel（`scripts/tunnel-fixed.sh`）— **仅云端服务器使用，本地调试默认禁用/忽略**

---

## 1. 环境与依赖清单（Agent 先核对这里）

### 1.1 必装依赖（全部装齐）

| 依赖 | 版本 / 说明 | 安装命令示例 | 用途 |
| :--- | :--- | :--- | :--- |
| **Node.js + npm** | **`>= 20`**（使用 `node:*` 模块、`scrypt`、原生 `fetch`） | macOS: `brew install node@20` 或 `nvm install 20`<br>Linux: `nvm install 20` | 运行 Express 服务、Agent 工具脚本 |
| **npm 依赖** | `express ^4.21.2`、`better-sqlite3 ^11.8.1`、`dotenv ^16.4.7` | `npm install`（或由 `agent:bootstrap --install` 自动执行） | Web 服务、SQLite 数据库、环境变量加载 |
| **C++ 编译工具链**（无预编译包时需要） | Xcode CLT / `build-essential` + `python3` | macOS: `xcode-select --install`<br>Linux: `sudo apt-get install -y build-essential python3` | 编译 `better-sqlite3` 原生模块 |
| **`ffmpeg` + `ffprobe`** | 需能从 `bin/` 访问（`hub-contract.js` 与 Python 脚本只查 `bin/`） | macOS: `brew install ffmpeg`<br>Linux: `sudo apt-get install -y ffmpeg`<br>随后执行 `node scripts/agent-bootstrap.js --link-ffmpeg` | 视频裁切、拼接导出、`hub-contract-v3` 静音版权红线校验 |
| **`vendor/wujie` 下载服务** | 源码已在本仓库 `vendor/wujie`；首次部署需安装 `.venv/bin/python`、`PLAYWRIGHT_BROWSERS_PATH` 浏览器，并使用 Google Chrome（macOS `/Applications/Google Chrome.app`） | 执行 `cd vendor/wujie && bash setup.sh`（`.venv`、浏览器、缓存不入库） | 从链接抓取下载视频（`scripts/start.sh` 必查） |
| **基础 Shell 工具** | `git`、`bash`、`curl` | 系统通常自带 | 拉取代码、启停脚本与端口探活 |

### 1.2 切片 / 打标 / 生成扩展依赖（按实际接入项安装）

| 组件 | 所需依赖 | 安装与获取说明 | 涉及文件 |
| :--- | :--- | :--- | :--- |
| **自动切片打标环境** | `uv`、Python `3.12`、`vendor/commerce-video-diagnosis/`（`requirements.txt` 含 `pydantic 1.x` / `opencv` / `PyYAML` / `requests`）+ `bin/ffmpeg` / `bin/ffprobe` | `curl -LsSf https://astral.sh/uv/install.sh \| sh`，就绪后运行 `bash scripts/setup-segment-env.sh` | `scripts/auto-segment-tag.py`、`scripts/setup-segment-env.sh` |
| **VLM 画面事实打标** | Python `3` + `requests`；需 `.env` 配 `DASHSCOPE_API_KEY`、`VLM_ENDPOINT`、`VLM_MODEL` | `pip install requests`（或使用上述 `.venv`） | `scripts/hec_classify.py` |
| **本地离线 ASR 转写** | `vendor/whisper.cpp/build/bin/whisper-cli`、模型 `vendor/whisper.cpp/models/ggml-base.bin`（约 141MB）、`bin/ffmpeg` | 编译 `whisper.cpp` 并下载 `ggml-base.bin` 放到对应目录 | `scripts/local_asr.py` |
| **视频生成（Montage SOP）** | `codebuddy` CLI（需 `/login` 登录）、Montage SOP 目录、本地配音 `.venv`（含 `mlx_audio`）与模型目录、可用 `ffmpeg` | 由使用者提供本机路径并写入 `.env` 的 `VIDEOGEN_*` | `server/routes/videogen.js`、`server/videogen-runner.js` |
| **Cloudflare 外网隧道**（**仅云端**） | `cloudflared`（系统 `PATH` 或 `bin/cloudflared`） | **本地调试默认不安装、不启用**；仅云端服务器需要外网穿透时安装 `brew install cloudflared` 并运行 `cloudflared tunnel login` | `scripts/tunnel.sh`、`scripts/tunnel-fixed.sh` |

---

## 2. 给 Agent 的部署执行流程（按顺序做）

### 步骤 1：运行环境自检（零依赖，可在 `npm install` 前执行）

```bash
node scripts/agent-doctor.js --json
```

（人类阅读可去掉 `--json`，或运行 `npm run agent:doctor`。）

该脚本会自动检测 Node 版本、`better-sqlite3`、`ffmpeg`/`ffprobe`、`.env`、存储路径挂载状态、`vendor/wujie` 及其他组件，并输出 **`askUser[]`** 询问清单（**绝不打印明文密钥**）。

---

### 步骤 2：`[ASK USER]` 必须询问使用者的配置与认证门禁

在执行初始化或启动前，检查 `agent-doctor.js --json` 的 `askUser[]`，逐项向使用者确认。

| 场景 | 触发条件 | Agent 应该怎么问使用者 |
| :--- | :--- | :--- |
| **1. 存储位置 `HUB_HDD_ROOT`**（**必问，绝不能跳过**） | `.env` 未显式设置 `HUB_HDD_ROOT`，或 `/Volumes/HDD` 未挂载 | “项目默认将视频素材、切片与成品存放在外置硬盘 **`/Volumes/HDD`**。请指定你这台电脑的实际存取位置：是有外置硬盘（请告诉我挂载路径），还是指定一个本地目录作为替代路径？另外数据库/元数据目录 `HUB_SSD_ROOT`（默认仓库内 `.dev-data/ssd`）是否需要一并修改？” |
| **2. 密钥与初始密码**（必问） | `.env` 缺少或仍使用默认 `HUB_SESSION_SECRET` / `HUB_ADMIN_PASSWORD` / `HUB_OWNER_PASSWORD` | “是否允许工具自动生成随机强密钥与初始账号密码写入 `.env`（不会在对话中回显明文），还是由你指定 `admin` / `owner` / `mate1` / `mate2` 的密码？” |
| **3. `vendor/wujie` 下载服务**（必装依赖） | 缺少 `vendor/wujie/.venv/bin/python`（源码 `vendor/wujie/wujie/server.mjs` 已随仓库提供） | “本仓库已包含无界下载服务源码 `vendor/wujie`，但运行依赖尚未安装。请确认执行 `cd vendor/wujie && bash setup.sh`（会创建 `.venv` 并准备浏览器）。” |
| **4. 自动切片环境**（按需） | 缺少 `vendor/commerce-video-diagnosis/.venv` | “是否同时部署自动切片打标依赖 `vendor/commerce-video-diagnosis`？如果需要，请提供其仓库地址或本地路径。” |
| **5. VLM 自动打标**（按需） | 需要运行 `scripts/hec_classify.py` 或带 VLM 的打标 | “请提供 `DASHSCOPE_API_KEY`、`VLM_ENDPOINT`、`VLM_MODEL`（写入 `.env`，不要提交到 git）。” |
| **6. 视频生成 / Montage SOP**（按需） | 需要启用「视频生成」页面 | “请提供本机 `VIDEOGEN_SOP_ROOT`（含 `doc/workflow/Montage.md`）、`VIDEOGEN_CLI_BIN`（`codebuddy` 路径），并确认已执行 CLI `/login` 登录。” |
| **7. Cloudflare 固定隧道**（**仅云端，默认跳过**） | **仅当使用者明确要求在云端开外网访问**（或 `.env` 已配 `TUNNEL_DOMAIN` / 传 `--with-tunnel`） | 本地调试时**不要主动询问、不要安装、不要启动**；云端明确需要时，再请使用者提供 `TUNNEL_DOMAIN` 并执行 `cloudflared tunnel login` 完成授权。 |

> **关于外置硬盘参数化**：
> `server/config.js`、`scripts/start.sh`、`scripts/local_asr.py`、`scripts/hec_classify.py` 已统一读取 `HUB_HDD_ROOT`（默认值仍为 `/Volumes/HDD`）。只要你在 `.env` 中把 `HUB_HDD_ROOT` 设成使用者指定的路径（绝对路径），即可完整替代默认外置硬盘。
> **安全保护**：如果路径以 `/Volumes/` 开头但未真实挂载，程序会**拒绝启动**，防止误把大量视频写进 macOS 内置盘。

---

### 步骤 3：安装依赖并运行幂等初始化

1. 如缺系统依赖，先安装 `Node.js >= 20`、`ffmpeg`（及切片需要的 `uv`）。
2. 执行初始化脚本（把 `<使用者指定的存储路径>` 替换为步骤 2 询问到的路径；如有外置盘也可传 `/Volumes/HDD`）：

```bash
# 可先加 --dry-run 预览将要执行的动作
node scripts/agent-bootstrap.js \
  --hdd-root "<使用者指定的存储路径>" \
  --generate-secrets \
  --link-ffmpeg \
  --install
```

参数说明：
- `--hdd-root <dir>`：**指定视频、切片、成品、备份的存储根目录**，写入 `.env` 的 `HUB_HDD_ROOT`（默认 `/Volumes/HDD`）。
- `--ssd-root <dir>`：可选，自定义数据库、代理与下载队列元数据目录（默认 `<repo>/.dev-data/ssd`）。
- `--port <num>` / `--wujie-port <num>`：自定义工具台端口（默认 `3100`）与无界端口（默认 `3000`，会同时写入 `PORT` 和 `HUB_WUJIE_PORT`）。
- `--generate-secrets`：仅当 `.env` 中 `HUB_SESSION_SECRET` 或初始密码缺失/为默认弱值时生成随机值，**绝不覆盖使用者已填的值**。
- `--link-ffmpeg`：当 `bin/ffmpeg`、`bin/ffprobe` 不存在且系统 `PATH` 有对应命令时自动创建软链。
- `--install`：当 `node_modules` 缺失或 `better-sqlite3` 无法加载时自动执行 `npm install`。
- `--dry-run` / `--json`：预览模式 / 机器可读 JSON 输出。

3. 安装 `vendor/wujie` 的运行依赖（源码已在仓库中）：
   ```bash
   cd vendor/wujie && bash setup.sh
   ```
   （若同时部署了 `vendor/commerce-video-diagnosis`，再执行 `bash scripts/setup-segment-env.sh`。）

---

### 步骤 4：启动与停止服务

```bash
bash scripts/start.sh
```

启动后默认访问：
- 下载页（无界）：`http://127.0.0.1:3000`
- 素材工具台 / 内容库：`http://127.0.0.1:3100`

停止服务（拔外置盘前必须先执行）：

```bash
bash scripts/stop.sh
```

---

### 步骤 5：验收自检

```bash
node scripts/agent-verify.js --login-test --json
```

如果有 `hub-contract-v3.0` 样例 JSON（如 `03_真实样例_hub_contract_v3.json`），可一并做只读契约校验：

```bash
node scripts/agent-verify.js --login-test --contract-sample /path/to/03_真实样例_hub_contract_v3.json --json
```

验收通过标准：
- `health`: HTTP `200`, `ok: true`
- `auth_guard`: 未登录访问 `/api/auth/me` 返回 HTTP `401`
- `login_test`: 使用 `.env` 中 `HUB_ADMIN_PASSWORD` 完成 `login -> me -> logout` 闭环
- `contract_validate`（若指定样例）: 返回 `0 错误`

完成后提醒使用者：初始账号密码已写入本机 `.env`（`HUB_ADMIN_PASSWORD`、`HUB_OWNER_PASSWORD` 等），可自行查看登录。

---

## 3. 内置 Agent 工具速查

| 命令 | 说明 |
| :--- | :--- |
| `npm run agent:doctor` | 环境、存储挂载、依赖、凭证状态与 `askUser[]` 自检（支持 `--json`；云端检查隧道加 `--with-tunnel`） |
| `npm run agent:bootstrap` | 幂等创建 `.env`、写入 `HUB_HDD_ROOT`/`HUB_SSD_ROOT`、生成随机密钥、建目录、软链 `ffmpeg`/`ffprobe`、装依赖 |
| `npm run agent:verify` | 验证运行中服务的健康检查、鉴权拦截、登录闭环及 `hub-contract-v3` 样例校验 |

三个脚本均为**零外部依赖纯 Node 实现**，克隆仓库后即可直接运行。

---

## 4. 已知坑与安全提醒

1. **外置盘路径已统一参数化**：`server/config.js`、`scripts/start.sh`、`scripts/local_asr.py`、`scripts/hec_classify.py` 现已统一从 `HUB_HDD_ROOT` 读取（默认 `/Volumes/HDD`），`HUB_SSD_ROOT` 默认 `<repo>/.dev-data/ssd`。
2. **`ingest.js` 与 `ingest-test.js` 默认无界端口不一致**：前者默认 `18787`，后者与 `start.sh` 默认 `3000`。请通过 `.env.example` / `agent:bootstrap` 显式统一写入 `PORT=3000` 和 `HUB_WUJIE_PORT=3000`。
3. **`server/hub-contract.js` 仅查找 `bin/ffprobe`**：不会自动回退到系统 `PATH`，请确保运行过 `agent:bootstrap --link-ffmpeg`。
4. **`vendor/wujie` 源码已入库，但运行依赖不入库**：`.venv/`、`.browsers/`、`node_modules/`、`instance/`、`wujie/data/` 已被忽略；新机器执行 `cd vendor/wujie && bash setup.sh` 安装。`vendor/commerce-video-diagnosis`、`vendor/whisper.cpp` 仍按需单独获取。
5. **HEC 词表差异**：`scripts/hec_dictionary.json` 含 20 个 code（`H1–H7`, `E0–E7`, `C1–C5`），而 `server/hub-contract.js`（`hub-contract-v3.0`）仅放行 18 个 code（`H1–H6`, `E0–E7`, `C1–C4`）。联调时注意勿混用。
6. **`videogen` 包含来源机器默认路径**：`server/routes/videogen.js` 和 `server/videogen-runner.js` 默认指向原作者本机路径，新机器启用前必须在 `.env` 覆盖 `VIDEOGEN_*`。
7. **待加固安全项**：`POST /api/auth/register` 当前无邀请码限制且直接授予 `owner` 权限；`server/routes/hub-contract.js` 当前未挂载登录/API Key 鉴权；`server/routes/ingest-test.js` 对 `productId` 缺少路径字符校验。**云端对外网暴露前请务必先向使用者提示并完成加固。**
8. **系统 Node 版本过低（必查，2026-12-21 新机器实测）**：`scripts/start.sh` 会把 `/usr/local/bin` 提到 `PATH` 最前。若该目录下的 `node` 是旧版（实测为 `v14.17.3`），服务会报 `Cannot find module 'node:fs'` 或 `SyntaxError: Unexpected token '||='`，且进程启动即退出。
   - **解法**：确认可用 Node（`node -v` 需 `>=20`），在仓库 `bin/` 下建软链 `bin/node`、`bin/npm`、`bin/npx` 指向该 Node 的 `bin/` 目录。`bin/` 已在 `.gitignore` 中，软链不入库；`start.sh` 中 `$ROOT/bin` 位于 `PATH` 最前，会优先命中。
9. **代理导致外网下载极慢**：若机器设置了 `HTTP_PROXY`，官方 PyPI / evermeet 实测只有 30–70 KB/s，`pip install` 十几分钟无进展。
   - **解法**：pip 统一加国内镜像 `-i https://pypi.tuna.tsinghua.edu.cn/simple`（实测 10 MB/s）；`ffmpeg` 用 `pip install imageio-ffmpeg`，从其 wheel 中取内置静态二进制软链到 `bin/ffmpeg`；`ffprobe` 从 `https://evermeet.cx/ffmpeg/ffprobe-7.1.1.zip` 单独下载（约 25 MB，慢通道需数分钟），解压后放入 `bin/ffprobe`。
10. **Homebrew 可能不可用**：实测 `homebrew-core` 为 shallow clone，GitHub API 凭据失效，`brew install ffmpeg` 报 `no bottle available`，`brew search` 报认证错误。此时不要死磕 brew，直接走第 9 条的二进制方案。
11. **Playwright chromium 下载慢且非必需**：`vendor/wujie` 的取链逻辑支持 `CHROME_PATH`，会优先用系统 Chrome。macOS 若已装 `/Applications/Google Chrome.app`，可跳过 chromium 下载，避免 `setup.sh` 卡在 `playwright install chromium`；`scripts/start.sh` 已自动注入该变量。
12. **本地回环请求被代理拦截**：`curl http://127.0.0.1:PORT` 会走代理而报 `Failed to connect`，`agent-verify.js` 的 Node `fetch` 也可能 `ECONNREFUSED`。
   - **解法**：curl 一律加 `--noproxy '*'`；运行验收脚本前清掉代理：`env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy node scripts/agent-verify.js --login-test --json`。
13. **WorkBuddy 沙箱中后台进程保活**：普通 Bash 会话里用 `&` 或 `nohup` 拉起的进程会随命令结束被回收，`scripts/start.sh` 用 `&` 拉起子进程后自身退出，也会导致两服务随后消失（端口探测出现 `HTTP 000`）。
   - **解法**：把两个服务各自作为**常驻后台任务**启动，并让 server 进程前台 `exec`，不要通过会自行退出的 `start.sh`：
     - 工具台：`cd <repo> && export PATH="$PWD/bin:$PATH" && set -a && . ./.env && set +a && exec node server/index.js`
     - 下载页：`cd <repo>/vendor/wujie && export PATH="<repo>/bin:$PATH" && set -a && . <repo>/.env && set +a && export PORT=3000 WUJIE_DATA_DIR="<repo>/.dev-data/ssd/wujie-data" WUJIE_OUTPUT_DIR="$HUB_HDD_ROOT/raw" WUJIE_PYTHON="$PWD/.venv/bin/python" PLAYWRIGHT_BROWSERS_PATH="$PWD/.browsers" CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" && exec node wujie/server.mjs`
   - 普通终端手动部署不受此条限制，直接 `bash scripts/start.sh` 即可。
