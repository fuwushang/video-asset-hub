# 无界视频部署交接

本目录是 `video-asset-hub` 仓库内的 `vendor/wujie`，源码已随仓库提供；首次部署按仓库根 `README.md` 安装运行依赖（`.venv`、Playwright 浏览器等不入库）。下面的说明沿用原无界部署交接文档，并按本仓库约定订正了端口与启动方式：平台统一使用 `3000`（无界源码裸跑默认仍为 `18787`，见下文）。当前代码已按源视频方向分别处理横版和竖版，部署和迭代以 `wujie/spec.mjs` 和现有测试为准。[WorkBuddy 交接总览](https://www.workbuddy.cn/space/d/dgYSf1iB7a8rbiW4LuDOEW)

## 给接手 AI 的任务

1. 按仓库根 `README.md` 在目标机部署 `video-asset-hub`，`vendor/wujie` 直接使用本仓库源码，不再单独找仓库或复制独立副本。原机的目录、Git 远端、同步盘、运行进程、Chrome 资料目录和数据目录均留在原机。
2. 先跑「快速启动」和「验收」，用目标方有权使用的一条抖音作品做首条真实下载。根据实际需要再配置百应或罗盘。交付时汇报目标机系统、监听地址、数据与输出位置、测试结果和仍待验证的功能。
3. 后续迭代在本仓库副本执行。测试使用单独的端口、数据和输出目录。调试代理或浏览器失联时，仅在各自终端停止本副本启动的进程。

## 快速启动

建议使用 **Node.js 22、Python 3.13、npm、Bash**。默认部署适用于 macOS 或 Linux。Windows 可以在 WSL 里按 Linux 流程试跑，Windows 原生和 WSL 尚未验收。核心媒体处理依赖 PyAV 和 NumPy，通常可通过 pip 安装对应平台的预编译包。目标机需要能访问 npm、PyPI、Playwright 浏览器下载源和抖音视频服务。

在仓库根目录执行下面命令，由平台脚本同时拉起下载页（`3000`）与工具台（`3100`），脚本会为无界服务注入 `PORT=3000`：

```bash
bash scripts/start.sh
```

若需要单独操作无界服务，先安装依赖，再显式指定端口：

```bash
cd vendor/wujie
bash setup.sh
PORT=3000 bash start.sh
```

浏览器打开 **http://127.0.0.1:3000/**。保持终端开着，停止时按 Ctrl+C。默认只监听回环地址。当前 Web 服务没有多用户认证，按本地单用户工具运行。在远程目标机需要操作页面时，使用 SSH 本地端口转发，在自己的浏览器打开本地转发地址。

```bash
ssh -N -L 3000:127.0.0.1:3000 user@target
```

Linux 若提示浏览器缺系统库，在获准安装系统包的目标机执行以下命令。若浏览器下载受限但目标机已有可用 Chrome，可用 `WUJIE_SKIP_CHROMIUM_INSTALL=1 bash setup.sh` 安装其他依赖，并用 `CHROME_PATH=/系统上的/Chrome可执行文件 bash start.sh` 启动。macOS 也可以使用项目自动探测的系统 Chrome。

```bash
PLAYWRIGHT_BROWSERS_PATH="$PWD/.browsers" ./work/node_modules/.bin/playwright install --with-deps chromium
```

| 位置或变量 | 用途 |
| --- | --- |
| `PORT` | 服务端口；本仓库由 `scripts/start.sh` 注入 `3000`，无界源码裸跑默认 `18787` |
| `instance/data/` / `WUJIE_DATA_DIR` | 实例状态。包括配置、排队记录、作业快照、商品映射和采集进度 |
| `instance/output/` / `WUJIE_OUTPUT_DIR` | 默认成品根目录。待下载清单按商品名绑定同名子目录 |
| `.venv/` / `WUJIE_PYTHON` | Python 虚拟环境和可执行文件。覆盖时传绝对路径 |
| `WUJIE_SETUP_PYTHON` | 创建虚拟环境时的 Python，默认在目标机 PATH 中找 `python3` |
| `.browsers/` | 实例专用 Playwright 浏览器下载目录 |
| `CHROME_PATH` | 可选。指定核心下载链使用的浏览器可执行文件，任务仍在新建的临时上下文中取链 |

新部署以空队列启动，扩展及浏览器调试均按需启用。若在同一台目标机测试第二个实例，确认端口和数据、输出目录均不同，例如 `PORT=3001 WUJIE_DATA_DIR="$PWD/instance-test/data" WUJIE_OUTPUT_DIR="$PWD/instance-test/output" bash start.sh`（在 `vendor/wujie` 下单独启动；从仓库根启动请用 `PORT=3001 bash scripts/start.sh`）。旧实例的队列可能记有绝对目录，因此需要更换输出根目录时，先用空数据目录验证，或明确迁移本实例的目录绑定。升级时在目标机先停服务，备份其 `instance/data`，在副本上跑回归。回退时使用目标机旧的代码版本与配套状态备份。

## 验收

先执行以下命令。确认首页可开、`skillOk` 为 `true`、`runningJob` 和 `lastJob` 为 `null`、输出位置落在当前实例目录、待下载清单为空。初始化返回主要检查文件是否在位，浏览器会在正式提交任务前实际试启动。

```bash
curl -fsS http://127.0.0.1:3000/api/init
curl -fsS http://127.0.0.1:3000/api/pending
for test in wujie/test/*.mjs extensions/xiaohei/test/*.mjs; do
  node "$test" || exit
done
.venv/bin/python wujie/test/gear-pick.test.py
```

1. 在首页手工粘贴一条目标方有权使用的抖音作品链接，勾选「完整性校验」，执行下载。核对任务状态、保存路径、作品 ID 和实际文件。正常文件名为 `<作品ID>.mp4`，自动规整后为 `<作品ID>_2.mp4`。
2. 在新测试商品分组重复导入同一链接。确认队列去重、商品名和保存子目录一致。打开「一键循环下载」的计划时，确认显示每批 20 条，启动后逐商品、逐批串行。
3. 如需独立复核一个 MP4，从项目根目录执行以下命令。确认报告中 `verification_passed` 为 `true`，并比对 `--probe` 的宽高、时长和视频码率。校验会在 MP4 旁生成 JSON 报告。

```bash
.venv/bin/python wujie/normalize.py "/绝对路径/视频.mp4" --probe
.venv/bin/python douyin-default-download/douyin-default-download/scripts/verify.py "/绝对路径/视频.mp4"
```

## 实现逻辑

1. **任务与取链**。静态 UI 调用 `wujie/server.mjs`。服务将作品链接、分享短链或纯数字归一为作品 ID，用 `capture_batch.cjs` 在单个 Playwright Chromium 内建立独立临时上下文并行读取抖音作品详情。未命中时用四件套里的 `capture.cjs` 单条补取。页面出现验证码或内容不可访问时，根据任务日志核实。
2. **下载**。`direct_dl.py` 读取详情中的 `bit_rate` 档位，优先选同方向、尺寸和比例合规的档位。同档择较小体积，缺可用档位时取 `play_addr`。支持 Range 时分片下载，用 `.dlpart`。直链失败会重试，再走 `resolve.py`、`download.py` 和 `fetch_media.py` 兜底，另一通道用 `.part`。
3. **媒体验收与交付**。`verify.py` 用 PyAV 解码全部视频帧、计算 SHA-256，并在有下载报告时核对大小和哈希。随后按 `spec.mjs` 的本工具技术规则验收。横版 16:9 为 1280×720 到 2560×1440，竖版 9:16 为 720×1280 到 1440×2560，共用时长 4–300 秒、视频码率至少 516 kbps、文件上限 1000 MiB。合规即保留原尺寸，其他情况由 `normalize.py` 居中裁剪或缩放为 1920×1080 或 1080×1920，转换版重新检查规格及完整解码。规整成功后删除暂存的原片。技术验收只覆盖视频规格和完整性，素材授权及平台审核由使用方核实。
4. **状态与去重**。前端通过 SSE 收任务进度。`jobs/<id>/state.json` 保存状态，重启时恢复去重历史并按已有规则续跑近期任务。待下载清单按商品去重，历史商品沿用原分组和目录。队列计数是尚未提交的链接数。已提交但失败的素材在对应批次使用「重试失败项」。相关模块包括 `drain.mjs`、`auto.mjs`、`luopan-collect.mjs`、`luopan.mjs`。

## 可选的百应和罗盘入口

最快上手的方式是用目标方自己的账号在目标机手工打开百应或罗盘，复制作品链接，然后粘贴到对应入口。核心下载和粘贴导入可独立运行。扩展和 CDP 模式需要目标机独立 Chrome 资料目录及账号权限。登录、访问配额与平台验证均由目标方在目标机处理。

### 罗盘连接扩展

在目标机 Chrome 打开 `chrome://extensions/`，开启开发者模式，加载 `wujie/luopan-extension/`。在同一份 Chrome 资料里打开已授权的罗盘标签页和工具首页。扩展走 `/api/luopan/`，按商品 ID 每批取 20 条，保存统计窗口及续取位置。**本仓库默认端口为 `3000`，但扩展源码 `manifest.json`、`background.js` 目前仍硬编码 `18787`；启用前必须把这两处地址改成实际端口（默认 `3000`），重新加载扩展，再刷新工具页。**

### 百应自动采集与罗盘 CDP 自动采集

1. 在独立资料目录启动目标机 Chrome。以下示例在项目根目录执行，Linux 用目标机的 `google-chrome` 或 `chromium` 替代示例路径。Chrome 启动后在独立窗口手工登录并打开相应商品页。此目录独立保存浏览器状态。
2. 另开终端启动包内代理。代理只从显式指定的资料目录读取 `DevToolsActivePort`，默认监听 127.0.0.1:13456，无需 WorkBuddy。先用 `curl` 检查 `/targets` 返回的页面确实属于新资料目录。
3. 再开终端用下面环境变量启动同一个副本的服务。若改代理端口，给代理传 `CDP_PROXY_PORT`，给 Web 服务传与其一致的 `WUJIE_CDP_PROXY`。代理和 Chrome 调试端口均应留在目标机回环地址。

```bash
# 终端 A
export WUJIE_CHROME_PROFILE="$PWD/instance/chrome-profile"
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --user-data-dir="$WUJIE_CHROME_PROFILE" --remote-debugging-port=0
```

```bash
# 终端 B
WUJIE_CHROME_PROFILE="$PWD/instance/chrome-profile" node tools/chrome-bridge.mjs
```

```bash
# 终端 C
curl -fsS http://127.0.0.1:13456/targets
WUJIE_CHROME_PROFILE="$PWD/instance/chrome-profile" \
WUJIE_CDP_PROXY=http://127.0.0.1:13456 bash start.sh
```

百应 CDP 模式用页面读数确认商品和页码，保留原代码的访问频率、条数限制和异常即停逻辑。若要启用小黑助手的翻页交叉对账，在同一独立资料目录加载 `extensions/xiaohei/`，从 `chrome://extensions/` 复制该实例生成的 ID，并给 Web 服务加 `WUJIE_XIAOHEI_ID=<目标机扩展ID>`。罗盘 CDP 自动采集还要在 macOS 下使用系统剪贴板，保留「视频分析 → 短视频列表」前台页面。Linux 可使用手工粘贴，或单独验收罗盘连接扩展。出现配额、验证码或安全验证提示时，停止自动流程并核对页面。

## 包内材料和迁移改动

- `wujie/` 包含当前服务、前端、下载与规整逻辑、测试和罗盘连接扩展。
- `douyin-default-download/douyin-default-download/scripts/` 包含取详情、解直链、下载、校验四件套。保留相对目录层级。 `work/` 含 Playwright 锁文件，`requirements.txt` 锁定 Python 依赖。
- `extensions/xiaohei/` 为小黑助手的源码和测试。 `tools/chrome-bridge.mjs` 取自本机 web-access 代理并改为显式独立资料目录，保留两个采集入口使用的接口。
- 纳入本仓库后，服务默认端口由平台约定为 `3000`（`scripts/start.sh` 注入 `PORT=3000`）；无界源码裸跑仍默认 `18787`，罗盘扩展里也残留 `18787` 硬编码，按上文同步后再启用。空白状态路径、输出路径、Python 定位、扩展访问来源和调试代理连接方式沿用原交接约定。原先服务自动拉起或按名称清理代理的逻辑，在副本里改成手工管理独立代理。原机源码与运行环境保持原样。
- 实例状态、客户素材、已下载视频、历史任务、浏览器资料、凭据和机器专属的二进制留在各自机器。可复现运行依赖由目标机安装。需历史数据时，应另行按目标方授权和目录映射处理。

## 本次交付已验证

在本机 macOS 临时副本完成 70 项现有单测，以及首页和 API、空白启动、队列去重、20 条分批计划、Chromium 实际预检、合成视频提交和 `_2.mp4` 交付。合成视频规整到 1920×1080，60 帧完整解码和 SHA-256 校验通过。另用独立 Chrome 资料目录测试了代理列出标签、执行简单表达式和拒绝浏览器跨源访问。用于验收的 Chromium 和依赖来自本机已安装版本。目标机全新联网安装、抖音真实作品下载、带登录态的百应与罗盘采集仍按上文在目标机验收。
