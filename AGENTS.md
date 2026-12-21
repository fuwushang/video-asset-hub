# AGENTS.md — `video-asset-hub` 部署与协作指令

> 完整部署步骤、依赖清单与排障见 [README.md](./README.md)。本文件是给 AI Agent 的快速行动约束。

## 标准部署流程（统一完整安装，不分模式）

> 全部必装与按需依赖清单（Node `>=20`、`better-sqlite3`、`ffmpeg`/`ffprobe`、`vendor/wujie`、`uv`/Python 等）见 [README.md §1](./README.md#1-环境与依赖清单agent-先核对这里)。

1. **先做自检**（零依赖，可在 `npm install` 前跑）：
   ```bash
   node scripts/agent-doctor.js --json
   ```
2. **必须暂停并询问使用者的项**（详见自检输出中的 `askUser[]`，禁止擅自跳过）：
   - **【必问】存储路径（`HUB_HDD_ROOT`）**：项目默认把视频、切片与成品存到外置硬盘 `/Volumes/HDD`。**必须问清楚使用者这台电脑的实际存取位置**——是有外置硬盘（告诉我挂载路径），还是指定一个本地目录替代默认的 `/Volumes/HDD`（如需单独指定 `HUB_SSD_ROOT`，默认仓库内 `.dev-data/ssd`，也一并确认）。
   - **【必问】密钥与初始密码**：是允许 `agent:bootstrap --generate-secrets` 自动生成随机 `HUB_SESSION_SECRET` / 初始账号密码写入 `.env`，还是由使用者指定。
   - **【必装依赖】`vendor/wujie` 下载服务**：无界源码已随本仓库提供，但 `.venv`、浏览器等运行依赖不入库；执行 `cd vendor/wujie && bash setup.sh` 安装，不要再向使用者索要源码。
   - **【按需】外部认证 / 可选组件**（仅在使用者明确要求启用对应功能时询问）：
     - 自动切片依赖：`vendor/commerce-video-diagnosis` 来源（配合 `uv` + Python `3.12` + `bash scripts/setup-segment-env.sh`）
     - VLM 画面打标：`DASHSCOPE_API_KEY`、`VLM_ENDPOINT`、`VLM_MODEL`
     - 视频生成（CodeBuddy CLI）：`VIDEOGEN_SOP_ROOT`、`VIDEOGEN_CLI_BIN`，并确认已完成 CLI `/login`
   - **【默认禁用 / 忽略】`cloudflared` 外网通道**：`cloudflared`（`scripts/tunnel.sh`、`scripts/tunnel-fixed.sh`）**仅用于云端服务器部署**，本地调试完全不需要。除非使用者明确提出“部署到云端并开外网隧道”，否则**不要安装 `cloudflared`、不要主动询问 `TUNNEL_DOMAIN`、也不要启动隧道**。
3. **执行幂等初始化**（传入使用者确认的 `<存储路径>`）：
   ```bash
   node scripts/agent-bootstrap.js --hdd-root "<存储路径>" --generate-secrets --link-ffmpeg --install
   ```
4. **启动全部服务**（下载服务 + 内容库工具台）：
   ```bash
   bash scripts/start.sh
   ```
   停止请用 `bash scripts/stop.sh`。
5. **运行验收**：
   ```bash
   node scripts/agent-verify.js --login-test --json
   ```

## 安全与红线

- **绝不**在对话、日志或提交记录中输出 `.env` 里的密码、API Key 或 Cookie 明文。
- **绝不**使用硬编码默认密钥（`dev-only-change-me`）或默认弱密码（`Admin@2026` / `owner123` / `mate123`）对公网暴露服务。
- **绝不**在未获使用者确认的情况下把视频写到未挂载的 `/Volumes/*` 路径、安装/开启 `cloudflared`、或修改 `~/.cloudflared/`。
- 如需接入生产端 `hub-contract-v3.0` 样例，先用 `node scripts/agent-verify.js --contract-sample <样例.json>` 做只读校验。
