# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- Web UI / 主题：新增 4 套可切换主题（墨夜/深林深色、纸白/暖砂浅色）；顶栏用独立主题胶囊
  （SVG 主题图标 + 当前主题名 + 展开箭头）与「运行设置 / 能力与配置」工具组分开，工具使用
  重新设计的 SVG 图标；主题菜单含配色预览与当前项标记，运行设置里的主题下拉同步支持；默认主题改为中性灰蓝，
  去掉全局径向渐变、logo 发光与青绿渐变按钮，统一用户气泡/强调色变量。
- Web UI：聊天、轨迹与请求详情里的图片支持点击放大预览（图片弹窗支持关闭按钮、Esc 与点击遮罩关闭）；
  顶栏新增「上下文已用百分比」chip（按最近一次请求输入 token / 配置的上下文预算计算，超 80%/95% 变色）；
  `npm start` / `porterai start` 通过页面心跳与 SSE 检测已有浏览器页面在线时跳过自动打开新标签页。
- Web UI：轨迹页助手条目单行紧凑展示，思考内容随助手展开一次显示（去掉内层二次折叠），
  「查看本次完整输入」移到条目右侧；聊天区新增用户提问快捷导航（默认收起为右侧小横杠，点击展开），并为每轮问答显示
  进行中的「已用时」与完成后的「本轮用时」。
- Web UI / 会话：轨迹页把「查看本次完整输入」并入对应助手消息，不再单独占一行；会话列表支持
  重命名（侧栏 ✎ 按钮 + 弹窗，写入 `session/renamed` log-only 事件，`POST /api/sessions/:id/rename`），
  留空可恢复自动标题，不改写历史日志。
- Web UI / 聊天：输入框支持直接粘贴图片（PNG/JPEG/WebP/GIF，最多 4 张、每张 5MB），
  带缩略图预览与移除；`POST /api/sessions/:id/messages` 支持 `images`，图片随 `user/message`
  进入模型历史（OpenAI `image_url`），并在聊天区与请求详情中展示。
- 文件工具：新增 `read_image`，支持 PNG/JPEG/WebP/GIF；校验魔数/大小并解析宽高，把图片作为多模态
  图片块随工具结果返回（OpenAI 兼容适配器序列化为 `image_url` data URL），记录到 `tool/result`
  事件并在 Web UI 聊天、轨迹与请求详情中展示；需要模型支持视觉输入。
- 文件工具：新增 `apply_patch`（对齐 DSH/Codex 补丁格式），支持一份补丁跨文件新增、更新、删除、
  移动 UTF-8 文本文件；整份补丁先只读预检（观测门禁、hunk 匹配、路径），任一失败不改任何文件；
  应用按顺序执行、遇错停止不回滚；保留 CRLF，并接入沙箱路径检查与工作区改动捕获。
- Web UI：深色 / 浅色主题切换；运行设置可编辑 API key、provider、模型、端点、工作区、沙箱、审批，
  保存后服务重建运行环境并刷新页面。
- 启动：`npm start` 自动安装依赖/构建并启动 Web UI（尝试打开浏览器）；`porterai start` 一键启动；
  没有 `--cwd` 时使用 Web 设置最后一次保存的工作区。
- 模型适配/Web UI：解析并展示 DeepSeek 等 OpenAI 兼容端点的 `reasoning_content`（思考过程），
  流式显示并写入 `assistant/message.reasoning` 供回放/审计。
- 系统提示词：增加按可见工具动态注入的 `tool:fs`、`tool:shell`、`tool:web`、`tool:background`、
  `tool:subagent`、`tool:workflow` 指导段落（文件工具选择、命令失败/超时、网页不可信内容与引用、
  后台任务收集、子代理/工作流协作）；移除硬编码的 `policy`/`scope` 与身份能力/验证说明，
  只保留最小 identity（改为 DSH 风格英文，并包含实际模型名），具体规则全部由可见工具和扩展贡献；
  最终回复与文件引用指导提取为默认挂载的内置插件 `deliverable-file-references`
  （section `ui:deliverable-file-references`）。
- 上下文迁移：项目说明（`PORTERAI.md` / `AGENTS.md`）和技能目录改为 `instructions-context` /
  `skills-context` 用户上下文快照，不再进入系统提示词；内容变化时追加更新，压缩遮蔽后会在
  下一次请求前重新注入；系统提示词不再因工作区说明或技能变化而失效。
- 轨迹视图：新增只读 `projectTrajectory` 与 `/api/sessions/:id/trajectory`，Web UI 增加「对话 / 轨迹」
  页签、系统提示词/工具定义快照、更新差异面板、上下文 current/replaced 状态、思考与工具时间线。
  `system/message` 记录 sections 快照；系统提示词变化改为 `replace` 旧节点，`request/header` 记录
  provider/model 与完整工具定义，供工具变化的 diff 和后续请求审计复用。
- 轨迹分页：`/api/sessions/:id/trajectory` 与 Web 轨迹视图默认只加载最新一页（50 条），
  通过 `before` 游标按需加载更早的历史、用 `from` 刷新已加载区间；Web 顶部提供「加载更早的历史」
  按钮，滚动到顶部自动加载并保持滚动位置，历史提示词差异会自动补载更早页面。
- 请求检查：新增每次模型调用的 `request` 边界事件与 `/api/sessions/:id/requests/:requestId`，
  按请求前缀重放当时的 system/messages/tools/采样配置；轨迹中每步可打开「模型输入 / HTTP 请求体」，
  HTTP body 与 OpenAI 适配器共用同一序列化函数，且不包含 API key。
- 沙箱审批：工作区外读取/写入以及 read-only 下的写操作和命令，从直接硬拒绝改为前端授权确认；
  命令里显式写出的外部路径/`..` 遍历也会转审批；批准只对当前调用生效一次，不改变会话 sandbox。
  `.git`/`.porterai` 保护、危险命令和密钥硬拒绝仍然优先于待处理的越界审批；子代理审批也会广播到 Web 页面。
- Web UI 可读性：请求详情只保留「模型输入 / HTTP 请求体」，模型输入中仅系统提示词默认展开，
  其余消息和工具定义默认折叠；聊天区把用户之后、最终回答之前的多个中间助手步骤和工具调用合并为
  默认折叠的「执行过程」；轨迹页的每条用户/助手条目及上下文、工具、压缩默认折叠，摘要先显示。
  非审批弹窗支持点击外侧关闭。
- 文件工具：`read_file` 改为带行号输出并限制单次 2000 行 / 约 50KB，增加长行、分页和续读提示；
  `edit_file` 支持一次提交多个互不重叠的 `edits`，处理 CRLF 匹配并返回修改行号；`write_file`
  明确用于新建或整文件重写。读取工具在模型可见工具描述和提示词中同步更新。
- 步数预算：`maxSteps` 默认提高到 200，Web 运行设置和配置文件可修改；最后一步改为禁止工具调用的
  finalization 收尾步骤，优先返回最终回答，空回答返回明确兜底文本；`turn/end` 和 Web 状态显示
  `max-steps`，不再只显示 `aborted`。
- 上下文：已知模型（如 `deepseek-flash` / `deepseek-v4-pro`）按实际上下文窗口压缩，`maxContextTokens`
  保留为未知模型兜底；压缩前先裁剪超大工具结果并保留原始日志；压缩摘要提示要求保留当前任务、已确认
  文件、已完成/未完成修改和下一步。
- 提示词拼装：重写 `core/prompt.ts`，引入集中 `PROMPT_ORDERS`、工具-owned `promptSections`、
  按可见工具条件注入和 `complete` 完整替换；核心 prompt 移除冗余工具名单、过期路径拒绝规则和
  过度约束，工具指导移至各工具定义文件。
- Prompt 稳定性：工作目录、沙箱/审批模式、模型、平台等运行事实从系统提示词移到按变化追加的
  runtime context，时间采样独立按刷新间隔注入，系统提示词不再因前端设置变化而失效；
  插件列表不再注入提示词。
- 工具顺序：模型可见的 tools schema 默认按名称字典序规范化，并支持配置 `toolOrder`
  （必须包含 `<unlisted-tools>`）显式固定顺序；请求体和 `request/header` 快照使用同一顺序，
  避免插件/MCP 注册顺序漂移破坏前缀缓存。
- 本轮工作区改动：git 仓库内每轮 turn 开始/结束时用临时 git index/object 目录记录工作区快照；
  非 git 工作区捕获 `write_file`/`edit_file` 修改前后的内容并用 `git diff --no-index` 比较。
  生成 `workspace/changes` log-only 事件；Web 对话尾部新增「已编辑 N 个文件」卡片，显示文件与
  增删行数，点击文件可查看 turn 开始/结束的 diff（diff 保存在 Host 内存，重启后不可用）。
- Web 搜索：新增 `web_search` 工具与 DeepSeek Search API provider，支持多 query、URL 去重、
  超时/凭据错误、拒绝重定向和外部不可信内容标记；`web_search` 与 `web_fetch` 分别拥有 prompt section，
  可通过 `web.search` 配置开关、端点和数量限制。
- Web 搜索收尾：无凭据时不注册工具并报告 `webSearchReady`；非本机端点强制 HTTPS；超时覆盖完整
  响应体；按 `requestsPerSecond` 限速；工具 schema 与 `maxQueries` 同步；增加真实 API 门控 smoke test
  和 401/403/429 错误分类。
- Web 搜索产品化：新增 Tavily provider 与 provider 选择；`ori_question` 传递最近用户任务；
  5xx/429 自动指数退避重试和进程内搜索缓存；`web_search`/`web_fetch` 统一到 `web` 服务层；
  Web 运行设置支持搜索开关/provider/端点/凭据变量/数量限制，工具结果 metadata 在 UI 展示来源卡片与引用列表。
- Web 渲染：Markdown 支持 GFM 表格与删除线；回答中的本地文件引用渲染为可点击的文件链接，点击后通过
  `/api/file` 预览（受沙箱路径检查约束）；增加 file-references prompt section，要求引用已有文件时使用链接并标注行号。
- LLM 传输恢复：把 `terminated` / premature close 等流式中断识别为传输错误；Web 在已有部分
  reasoning/文本输出时通过 `stream-reset` 清空瞬态内容并重试，避免 `emittedAny` 阻止恢复自动重试；
  错误消息区分“流式响应中断”和普通连接失败。
- 工具调用卫生：未知工具错误会给出最接近的可用工具建议（例如 `run_command → run_cmd`）；
  shell 提示明确要求使用 `run_cmd`；同一工具/参数连续重复 3/5/8 次时注入模型可见的重复调用提醒。
- Shell 工具增强：`run_cmd` 支持 `description`、`workdir`、后台任务和前台超时转 job；stdout/stderr
  分段并保留输出尾部，完整输出落盘；`run_cmd`/`bg_task` 支持一次性 `sandbox_permissions` +
  `justification` 审批；修复 `Select-String -Pattern` 正则被误判为工作区外路径的问题。
- 文档：重写中英文 README，统一项目定位、能力概览、快速开始、工具、架构、开发与文档导航，
  移除过时的测试数量和营销式表述。

### Fixed

- 时间上下文：会话重开或应用重启后从日志恢复上次 `time-context` 采样时间（没有则退回最后一条
  事件时间），不再把已有对话的下一轮误判为「本次会话的第一次采样」。
- Web UI：轨迹投影的用户消息保留并展示 `images`（粘贴的图片不再只在聊天区和请求详情可见，
  轨迹里也能看到缩略图与「N 张图片」摘要）。
- Web UI：待办计划只显示最近一轮写入的计划，新一轮未使用 `todo_write` 时不再把上一轮的旧计划
  留在输入框上方；本轮改动卡片默认只列出前 3 个文件，可点「展开全部」查看其余文件。
- Web：未知视图条目不再落入压缩卡片的渲染分支；修复旧前端加载新 `changes` 条目时
  显示“压缩：遮蔽 undefined 个节点”的误导性提示。
- 交互提问：Web 提问弹窗提交失败时不再静默关闭并丢失问题；处理 `question-settled` SSE 与
  POST 响应的竞态，避免连续问题时丢掉下一题；修复单问题输入框按 Enter 直接关闭
  `method="dialog"` 表单却不提交的问题。
- 缓存：maxSteps 收尾不再把请求的 tools 设为空，改为保留 tools 声明并忽略收尾阶段的工具调用，
  避免收尾时整个请求前缀缓存失效。
- 缓存/思考：DeepSeek 携带 tools 的请求按 API 要求回传历史 `reasoning_content`，
  并保留在派生消息中；请求详情里的 HTTP body 与实际请求保持同一序列化结果。
- 缓存/上下文：运行事实只在变化时追加 `runtime-context` 快照，并移除会随工具操作变化的
  工作目录文件数；时间采样拆到 `time-context`，首次注入后默认每 10 分钟刷新一次，
  不再每一步写入历史。两者仍只追加、不改写早期消息，既控制历史体积，又保持模型前缀
  缓存稳定；旧快照由压缩裁剪。
- 用量：解析并记录模型返回的缓存命中/未命中输入 token（DeepSeek `prompt_cache_hit_tokens` /
  `prompt_cache_miss_tokens`、OpenAI `prompt_tokens_details.cached_tokens`），
  `inspect`、CLI 运行页脚和 Web 页脚展示缓存命中率。
- Windows 短路径（8.3）/ junction 作为工作区时，`workspace-write` 误判为越界；
  `checkPath` 现在统一按真实路径比较，并补充回归测试。
- CLI 的 `--read-only` / `--danger` 标志会被未提供的 `--sandbox` 默认值覆盖，导致实际仍以
  `workspace-write` 启动；现在布尔标志与 `--sandbox` 分别保留，并补充回归断言。
- Web UI 在空工作区（没有当前会话）直接输入消息时，发送函数因为 `sessionId` 为空而静默返回；
  现在发送前会自动创建会话。

## [0.1.0] - 2026-12-12

首个公开版本：可安装、可扩展、可审计的本地 AI agent harness。

### Added

**核心运行时**

- 事件日志（`session.v1.jsonl`）+ surface 投影；只追加、可回放、可审计。
- 上下文压缩：预算估算、安全切点、摘要替换、失败降级。
- 运行时上下文：每步替换的 user 消息（不污染系统提示词）。
- 崩溃修复：未闭合 turn / 缺失工具结果补记。
- 会话锁（pid + host 检测）与原子写。
- 工具流水线：schema 校验、pre/post waterfall、审批、超时/取消、观察者。
- 有界并发：并发安全工具分组，结果按调用顺序落账。

**模型**

- OpenAI 兼容适配器：流式、工具调用、重试（429/5xx，尊重 Retry-After）、超时/取消。
- provider 预设：DeepSeek / OpenAI / OpenRouter / Ollama / LM Studio / vLLM / custom。
- 离线适配器：scripted / dynamic / mock。

**工具**

- `read_file`、`write_file`（原子写）、`edit_file`、`list_dir`、`glob`、`grep`。
- `run_cmd`（PowerShell/bash、进程树清理、输出上限）。
- `web_fetch`（HTML 转文本、SSRF 防护）。
- `todo_write`、`memory_search`、`skill`。

**安全**

- 沙箱三模式；真实路径解析（Windows junction）；`.git`/`.porterai` 写保护。
- 命令硬拒绝 + 转审批规则。
- 审批 fail-closed（无通道/超时/异常均拒绝）。
- 密钥脱敏、凭据文件（0600）、参数密钥检测。
- Web 默认回环、非回环强制 token、CSP、静态白名单、请求体上限。

**扩展**

- 插件：本地 `.mjs` / npm 包，注册工具、策略、提示词段落、技能目录。
- 技能：`SKILL.md` 发现与渐进披露。
- MCP：stdio 客户端、分页 tools-list、工具桥接、错误传播。
- 示例：word-count 插件、secret-guard 策略、code-review 技能、echo MCP server。

**多智能体与长时**

- 子代理 spawn/fork、独立会话与观测、并发/深度上限、取消。
- 后台任务（命令）与完成通知注入。
- workflow 脚本（agent/parallel/pipeline/phase/log）。
- 目标状态机（持久化、轮次、变更历史、update_goal）。
- 调度器（RRULE 子集、停机补发、单实例 daemon）。
- 跨会话记忆倒排索引（英文词 + 中文二元组、增量索引）。

**界面与运维**

- CLI：19 个命令、流式输出、审批、doctor、demo。
- Web UI：会话、消息、工具卡片、计划、流式、停止、审批、能力面板。
- HTTP + SSE API；token 鉴权。
- 结构化日志（JSONL、脱敏）。
- Windows 安装器/卸载器（用户级 PATH，无需管理员）。
- GitHub Actions：Windows/Ubuntu × Node 20/22；Windows 安装器冒烟；tag 发布。

**文档**

- README（中/英）、快速开始、架构、CLI、配置、工具、安全、扩展、多智能体、
  长时运行、HTTP API、开发、设计取舍（ADR）、FAQ。

### Security

- 默认 `workspace-write` + `approval=auto` + 回环 Web。
- 修复：Windows junction 可绕过沙箱（`realpathSync.native`）。
- 修复：等待类工具成功后未清理超时定时器导致进程挂起 100 秒。

### Known limitations

- 进程内 agent，无 OS 级隔离与多租户。
- 会话列表线性扫描；记忆为 JSON 倒排。
- 流式 usage 可能缺失（UI 标注估算）。
- `workflow` 使用 `node:vm`，不是安全边界。
- Web 全量渲染，长会话性能有限。
