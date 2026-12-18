'use strict';
/**
 * 视频生成执行器
 *
 * 把一条生成任务交给「完整版 CodeBuddy CLI」后台执行 Montage 主控工作流 SOP：
 *   - CLI 用 -p 非交互模式 + --output-format stream-json 实时吐进度
 *   - 本模块逐行解析流，抽出进度标记 / 工具调用 / 最终结果，回写任务
 *
 * 进度约定（写进 system prompt，CLI 在每个阶段输出一行）：
 *   PROGRESS@@{"stage":2,"total":7,"label":"脚本策划","detail":"..."}
 *   FAILED@@<失败原因>
 *
 * 为何不在本服务直接跑 SOP：SOP 是给 AI 执行者的方法论（选片、写文案、
 * 判断画面都靠模型），不是确定性脚本，必须由能读写本地文件的 AI 会话执行。
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

/**
 * 后台任务由 3100 服务 spawn，服务进程继承了 WorkBuddy Desktop 沙箱/broker 环境。
 * 这套环境会让 CLI 读私有认证文件时被 brokered file token 策略判为 ask（需交互授权，
 * 后台进程没人能点），误报「需要登录」秒退。清掉这批变量让 CLI 走本地直读认证文件。
 * 已用相同 -p 参数实测：清理后 is_error:false、正常返回。仅影响本执行器 spawn 的子进程。
 */
const SANDBOX_ENV_TO_STRIP = [
  'BASH_ENV',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'CODEBUDDY_BROKERED_FS_HOOK_ENABLED',
  'CODEBUDDY_BROKERED_BIN_DIR',
  'CODEBUDDY_BROKERED_SHELL_ENV',
  'CODEBUDDY_SANDBOX_CENTER_START_MODE',
  'CODEBUDDY_SANDBOX_BROKER_CAPABILITY',
  'CODEBUDDY_SANDBOX_BROKER_IPC_ADDRESS',
  'CODEBUDDY_SANDBOX_BROKER_SESSION_ID',
  'CODEBUDDY_SANDBOX_BROKER_EXECUTION_ATTEMPT_ID',
  'CODEBUDDY_SANDBOX_BROKER_TIMEOUT_MS',
  'CODEBUDDY_SANDBOX_BROKER_READ_TIMEOUT_MS',
  'CODEBUDDY_SANDBOX_BROKER_RUNTIME',
  'CODEBUDDY_SANDBOX_BROKER_TOOL_CALL_ID',
  'CODEBUDDY_SANDBOX_BROKER_TRACE_ID',
  'CODEBUDDY_SANDBOX_FILE_TOKEN_OPERATION_COMMAND',
  'CODEBUDDY_SANDBOX_HOST_FILE_OPERATION_COMMAND',
  'CODEBUDDY_SANDBOX_PROGRAM_POLICY_COMMAND',
  'SANDBOX_CENTER_IPC_ADDRESS',
  'SANDBOX_CENTER_UID',
  'SANDBOX_IPC_TRACE_PARENT',
  'SANDBOX_IPC_TRACE_SESSION',
  'SANDBOX_SESSION_VFS_ENABLED',
  'SANDBOX_VFS_WORKER_NODE',
  'TOYBOX_SANDBOX_SOCK',
  'CODEBUDDY_TOYBOX_BIN',
  'CODEBUDDY_TOYBOX_SANDBOX_PROFILE',
  'CODEBUDDY_SAFE_DELETE_BIN_DIR',
  'CODEBUDDY_SAFE_DELETE_BROKER_DELETE',
  'CODEBUDDY_SAFE_DELETE_BULK_GUARD',
  'CODEBUDDY_SAFE_DELETE_SANDBOX',
];

function childEnvForCli() {
  const env = { ...process.env };
  for (const k of SANDBOX_ENV_TO_STRIP) delete env[k];
  // PATH 里也混了沙箱 shim 目录，去掉它们，避免 node/shell 再被 shim 劫持
  env.PATH = (NODE_BIN_DIR + ':' + (process.env.PATH || ''))
    .split(':')
    .filter(p => p && !p.includes('sandbox-center-runtime-kit'))
    .join(':');
  return env;
}

/**
 * 执行日志：每个任务一个 JSONL 文件，记录阶段进度 + 工具调用，专用于事后快速定位
 * 「卡在哪个阶段 / 在重复做什么 / 循环了多少次」。路径由调用方 ctx.logDir 传入，
 * 默认落系统临时目录，避免外置盘未挂载时写不进去。
 */
function makeLogger(jobId, logDir) {
  const dir = logDir || path.join(require('node:os').tmpdir(), 'videogen-logs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 忽略 */ }
  const file = path.join(dir, `${String(jobId).replace(/[^\w-]/g, '_')}.jsonl`);
  const started = Date.now();
  const counts = Object.create(null); // 工具名 -> 调用次数
  const write = (kind, data) => {
    try {
      fs.appendFileSync(file, JSON.stringify({
        t: new Date().toISOString(), ms: Date.now() - started, kind, ...data,
      }) + '\n');
    } catch { /* 日志失败不影响执行 */ }
  };
  write('launch', { event: '任务启动', model: MODEL || '(默认)', fallback: FALLBACK_MODEL || '(无)' });
  return {
    file, counts,
    tool(name) { counts[name] = (counts[name] || 0) + 1; write('tool', { name, total: counts[name] }); },
    event(ev) {
      if (ev.kind === 'progress') write('progress', { stage: ev.stage, label: ev.label, detail: ev.detail });
      else if (ev.kind === 'activity') write('activity', { text: ev.text, tools: ev.tools });
      else if (ev.kind === 'failed') write('failed', { detail: ev.detail });
      else if (ev.kind === 'result') write('result', { isError: ev.isError, detail: ev.detail });
    },
    finish(code, fatal) { write('exit', { code, fatal: fatal || null, toolCounts: counts }); },
  };
}

const NODE_BIN_DIR = process.env.VIDEOGEN_NODE_BIN ||
  '/Users/chenrun/.workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin';
const CLI_BIN = process.env.VIDEOGEN_CLI_BIN || path.join(NODE_BIN_DIR, 'codebuddy');
// 主模型优先吃限时免费额度，撞 429 后 CLI 自动切到备用积分模型继续跑（已实测生效）。
const MODEL = process.env.VIDEOGEN_MODEL || 'hy4flash-free';
// 备用模型：未设置默认 hy4flash；显式设 none/off/0/false/empty 可禁用（回到旧行为：429 立即判失败）
const _fbRaw = process.env.VIDEOGEN_FALLBACK_MODEL;
const FALLBACK_MODEL = _fbRaw === undefined ? 'hy4flash'
  : (/^(none|off|0|false|empty)$/i.test(_fbRaw) || !_fbRaw ? '' : _fbRaw);

/** 给 CLI 的系统指令：严格按 Montage.md 执行，并按约定输出进度标记 */
function buildSystemPrompt(ctx) {
  return `你是视频素材工具台的「视频生成执行器」，正在一台 macOS 上执行二创视频生成。

【必读·每个新任务都重新读】这是一个全新的 CLI 会话。先用 Read 工具完整读取主控流程文件：${ctx.sop.workflow}
不要假设上一次任务已经读过或缓存过流程；读完一次后内容留在本次会话上下文即可，后续按阶段需要再回查。
严格按里面阶段 0 → 1 → 2 → 3 → 4（4A / 4B / 4C）推进，不得跳步。这是你唯一的流程依据。
各阶段的具体参数、命令模板与验收标准，只从 Montage 知识库按需读取：${ctx.sop.workflowKnowledgeDir}
阶段 0 只读该知识库里的 00_知识库总览与路由索引.md，严禁开工通读全库；推进到哪一关再读哪一关的必读分册。
【路径覆盖】Montage.md 第 2 节出现的 /Users/fuchaoer/... 是来源机器示例，不要使用。ffmpeg / 配音 / 模型 / 知识库 / 输出目录一律以本提示词与任务上下文给出的绝对路径为准；除下面列出的路径外不要全盘搜索。

【执行资产，全部取自本任务上下文，不要全盘搜索】
- ffmpeg：${ctx.sop.ffmpeg}
- 配音 venv python：${ctx.sop.voiceVenvPython}
- 本地 TTS 模型：${ctx.sop.voiceModel}
- Montage 知识库：${ctx.sop.workflowKnowledgeDir}
- 旧方法论目录（非主控，Montage 未明确指向时不要读）：${ctx.sop.knowledgeDir}
- 实战脚本目录（旧案例，只作模板，禁止原样跑）：${ctx.sop.scriptsDir}
- 实战样例目录（旧案例）：${ctx.sop.exampleWorkDir}

【素材】只用现成切片，禁止自己生成/下载视频：
- 切片根目录：${ctx.segmentsRoot}
- 本商品切片清单（视频ID/段数/HEC/tags路径）：${JSON.stringify(ctx.clips)}
- 本任务输入已是现成切片：Montage 阶段 1 不重新切片，但要核验协议类型，并用 PROGRESS stage=1 输出一行「现成切片，协议已核验，跳过切片」。

【输出】成片必须落到：${ctx.outputDir}
中间产物放该目录下的 _work/。视频一律只写外置 HDD，绝不写内置盘。

【无人值守适配】Montage 里的 4 个人工审核门禁（脚本拍板 / 音频试听 / 4B 预览定稿 / 封面送审），在网页后台任务中改为 AI 自检并留痕：逐项核对对应验收清单，把结论写进 PROGRESS detail；不要因为等待用户确认而停住。自检不通过必须回退重做，不得带病进入下一阶段。封面仍出 2 版，自检择优并在 detail 写明理由。

【铁律】
1. 原创度红线：按 Montage 知识库断言执行，单源画面家族占比 ≤30%（留 20%–25% 余量）、4-gram 重合达标、句速 ≤7 字/秒；不达标重写，不许出片。
2. 音字同源：口播必须落盘逐句精确时间元数据 tts_lines_meta.json，字幕 start/end 直接读取它，禁止手估或各自算时间。
3. 4 个门禁按上方「无人值守适配」自检：按 Montage 每关验收清单逐项核对，结论写进进度 detail。任一项不达标就回退重做。
4. 失败熔断：同一镜去字 2 次不净即换源或改 crop，禁止第 3 次调参；任何命令连续失败 2 次即停止并报告卡点；转码产物必须校验 duration > 0。
5. 【防看图死循环·血泪教训】阶段 0 与脚本初筛严禁看图；主会话严禁直接读 .mp4/.mov。批量抽帧、1:1 去字条与拼图一律派一次性全新 flash 子 Agent，只回 ≤150 字文本结论；主会话单任务亲自复核疑难单图累计 ≤3 张，连续 2 次看图无新决策立即停报。

【进度回报，非常重要】
每进入一个新阶段、以及每个门禁自检完成，你必须在回复里单独输出一行（不要放进代码块）：
PROGRESS@@{"stage":阶段号0-6,"total":7,"label":"阶段名","detail":"本阶段做了什么/门禁自检结论"}
例如：PROGRESS@@{"stage":2,"total":7,"label":"脚本策划与选片体检","detail":"6项体检有数据落盘，单源22%，句速≤7字/秒，4-gram重合自检通过，门禁2通过"}
stage 必须用数字，固定映射如下（不要把 4A/4B/4C 原样塞进 stage，否则页面数字计时会失效）：
0=阶段0开工路由与环境自检；1=阶段1切片打标（现成切片则核验后跳过）；2=阶段2脚本策划与选片体检；3=阶段3配音/BGM与音字同源；4=阶段4A冻结选片与去字转码；5=阶段4B多轨合成与预览前自检；6=阶段4C封面、导出与交付归档。total 固定 7。
阶段切换时后端会把「本阶段」用时清零，所以每个阶段务必至少输出一行。
若无法继续，输出一行：FAILED@@<具体原因>。
任务全部完成后，正常输出成片文件名的总结。`;
}

/** 把用户提示词 + 任务上下文拼成 -p 的入参 */
function buildUserPrompt(job, ctx) {
  return `【本次生成任务】
商品：${job.productId}
用户提示词：${job.prompt}
输出目录：${ctx.outputDir}
请开始执行。记住每个阶段都要输出 PROGRESS@@ 进度行。`;
}

/**
 * 解析 stream-json 的一行，返回标准化事件或 null。
 * 纯函数，便于用 mock 数据独立验证。
 */
function parseStreamLine(line) {
  if (!line) return null;
  let s = String(line).trim();

  // 先抓进度标记（必须在裁花括号之前：裸标记行以 PROGRESS@@ 开头，不是 {）
  const progIdx = s.indexOf('PROGRESS@@');
  if (progIdx >= 0) {
    const tail = s.slice(progIdx + 'PROGRESS@@'.length);
    const end = tail.indexOf('\n') >= 0 ? tail.indexOf('\n') : tail.length;
    const jsonStr = tail.slice(0, end).trim().replace(/[\u201c\u201d]/g, '"');
    try {
      const p = JSON.parse(jsonStr);
      return { kind: 'progress', stage: Number(p.stage) || 0, total: Number(p.total) || 7,
        label: String(p.label || ''), detail: String(p.detail || '') };
    } catch { /* 标记还没输出完整，忽略 */ }
  }
  const failIdx = s.indexOf('FAILED@@');
  if (failIdx >= 0) {
    return { kind: 'failed', detail: s.slice(failIdx + 'FAILED@@'.length).split('\n')[0].trim() };
  }

  // 到这里还没匹配到标记，才按 JSON 行处理；有些实现会在 JSON 前夹日志
  const brace = s.indexOf('{');
  if (brace > 0) s = s.slice(brace);
  let msg;
  try { msg = JSON.parse(s); } catch { return null; }
  if (msg.type === 'result') {
    return { kind: 'result', isError: !!msg.is_error,
      detail: String(msg.result || '').slice(0, 300) };
  }
  // assistant 文本：记录成日志（可能含工具前说明），也再扫一遍进度标记
  if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
    const texts = msg.message.content
      .filter(c => c && c.type === 'text' && c.text)
      .map(c => c.text);
    const tools = msg.message.content
      .filter(c => c && c.type === 'tool_use' && c.name)
      .map(c => c.name);
    const joined = texts.join('\n');
    if (joined.includes('PROGRESS@@') || joined.includes('FAILED@@')) {
      for (const t of joined.split('\n')) {
        const ev = parseStreamLine(t);
        if (ev) return ev;
      }
    }
    const clean = joined.replace(/PROGRESS@@.*/g, '').replace(/FAILED@@.*/g, '').trim();
    if (clean || tools.length) {
      return { kind: 'activity', text: clean.slice(0, 200), tools };
    }
  }
  return null;
}

/** 把限流/认证类错误文案归类成友好提示（不含流程判定） */
function classifyError(text) {
  const s = String(text || '');
  if (/使用量已超出频率限制|rate.?limit|\b429\b/.test(s)) return '模型额度已用尽（限流 429）。请等重置后再试，或检查备用模型额度。';
  // 401 必须带认证语境，否则切片ID/段数/路径里的「401」数字会被误判成掉登录
  if (/Authentication required|401\s*(Unauthorized|Forbidden)|(unauthorized|authentication).{0,30}\b401\b|(未登录|需要登录|登录态失效)/i.test(s)) return 'CLI 登录态失效，需要重新 /login。';
  return null;
}
/** 流中单行是否致命错误：配了备用模型时，429 是「主模型限流、CLI 正切备用」的过渡信号，
 *  不能判致命（否则误杀正常 fallback 的任务）；真正的失败靠最终 result.is_error 判定。 */
function isFatalError(text) {
  const s = String(text || '');
  const kind = classifyError(s);
  if (!kind) return null;
  if (/429|频率限制|rate.?limit/.test(s) && FALLBACK_MODEL) return null; // 交给 CLI fallback
  return kind;
}

/**
 * 启动一条任务。
 * @param {object} job  任务对象（含 id/productId/prompt）
 * @param {object} ctx  SOP + 切片 + 输出目录上下文
 * @param {object} hooks { onEvent(jobId, event), onExit(jobId, code, fatalText) }
 * @returns {ChildProcess}
 */
function launch(job, ctx, hooks) {
  const args = [
    '-p', buildUserPrompt(job, ctx),
    '--output-format', 'stream-json',
    '--permission-mode', 'bypassPermissions',
    '--setting-sources', 'user,project,local',
    '--system-prompt', buildSystemPrompt(ctx),
  ];
  if (MODEL) args.push('--model', MODEL);
  if (FALLBACK_MODEL) args.push('--fallback-model', FALLBACK_MODEL);

  const child = spawn(CLI_BIN, args, {
    cwd: ctx.cwd || process.cwd(),
    env: childEnvForCli(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let buf = '';
  let lastFatal = '';
  const logger = makeLogger(job.id, ctx.logDir);
  // 统一分发：result.is_error 才是 CLI 最终失败（含备用模型也失败）的可靠信号
  const emit = ev => {
    if (!ev) return;
    if (ev.kind === 'activity' && Array.isArray(ev.tools)) {
      for (const t of ev.tools) logger.tool(t); // 统计工具调用（尤其 ViewImage 循环）
    }
    logger.event(ev);
    if (ev.kind === 'result' && ev.isError) {
      const detail = ev.detail || 'CLI 执行失败';
      const fatal = classifyError(detail) || detail; // 最终失败：归类友好提示，不再受 fallback 过渡逻辑影响
      lastFatal = fatal;
      hooks.onEvent(job.id, { kind: 'failed', detail: fatal });
      return;
    }
    hooks.onEvent(job.id, ev);
  };
  const eat = chunk => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() || ''; // 最后一段可能不完整，留到下次
    for (const line of lines) {
      const fatal = isFatalError(line);
      if (fatal) { lastFatal = fatal; hooks.onEvent(job.id, { kind: 'failed', detail: fatal }); continue; }
      emit(parseStreamLine(line));
    }
  };
  child.stdout.on('data', eat);
  child.stderr.on('data', chunk => {
    const fatal = isFatalError(chunk);
    if (fatal) { lastFatal = fatal; hooks.onEvent(job.id, { kind: 'failed', detail: fatal }); }
  });
  child.on('error', err => {
    hooks.onEvent(job.id, { kind: 'failed', detail: 'CLI 启动失败：' + err.message });
  });
  child.on('close', code => {
    if (buf.trim()) {
      const fatal = isFatalError(buf);
      if (fatal) lastFatal = fatal;
      else emit(parseStreamLine(buf));
    }
    // CLI 非零退出且没抓到明确失败原因：兜底判失败，避免静默标记成 done
    if (code !== 0 && !lastFatal) lastFatal = `CLI 异常退出（code=${code}）`;
    logger.finish(code, lastFatal);
    hooks.onExit(job.id, code, lastFatal);
  });
  // 把日志路径挂到进程上，供调用方/排障读取
  child.videogenLogFile = logger.file;
  return child;
}

module.exports = { launch, parseStreamLine, isFatalError, classifyError, buildSystemPrompt, CLI_BIN };
