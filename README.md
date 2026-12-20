<p align="center">
  <img src="docs/assets/logo.svg" alt="PorterAI Harness" width="340" />
</p>

<p align="center">
  本地优先、可审计、可扩展的生产级 AI Agent Harness<br/>
  <sub>Windows 优先 · 零运行时依赖 · 开源 MIT</sub>
</p>

<p align="center">
  <a href=".github/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/grenouille-tony/porterai-harness/ci.yml?branch=main&style=flat-square" /></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D20.11-3c873a?style=flat-square" />
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%2F11-0078d4?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
  <img alt="Runtime deps" src="https://img.shields.io/badge/runtime%20deps-0-success?style=flat-square" />
</p>

<p align="center">
  <a href="docs/getting-started.md">快速开始</a> ·
  <a href="docs/architecture.md">架构</a> ·
  <a href="docs/cli.md">CLI</a> ·
  <a href="docs/security.md">安全</a> ·
  <a href="docs/extensions.md">扩展</a> ·
  <a href="README.en.md">English</a>
</p>

---

## 这是什么

**PorterAI Harness** 是一个跑在你自己机器上的 AI agent 运行时。它把"模型说的话"变成可审计的动作：读写文件、执行命令、调用外部工具（MCP）、派发子代理、跨轮推进目标。

它面向本地开发与自动化场景，把 agent 真正需要的基础设施一次做齐：事件日志、工具边界、上下文压缩、
扩展机制、CLI/Web、长时运行。工程层包括类型检查、75 个自动化测试、CI、Windows 安装器、审批 UI、
结构化日志、会话锁、崩溃修复与限流。

> 一句话：**不是一个只跑 demo 的 agent，而是一个能长期运行、能复盘每一步、边界清晰的工作台。**

### 它和"套壳聊天框"的三点区别

| | 常见实现 | PorterAI Harness |
|---|---|---|
| **真相** | 消息数组在内存里，崩了就没了 | 事件日志是唯一真相；消息历史是从日志**投影**出来的，可回放、可审计、可修复 |
| **安全** | 提示词里写"不要删除文件" | 沙箱按真实路径（含 Windows junction）判断；危险命令硬拒绝；审批**失败即关闭** |
| **扩展** | 加工具要改主循环 | 工具/策略/提示词/技能/MCP 都走注册表，主循环一行不改 |

---

## 30 秒离线体验（不需要 API key）

```powershell
npm install -g porterai-harness
porterai demo
```

`demo` 会在系统临时目录里跑六个场景并清理：

```text
tour      文件工具 + 写前必读 + 计划 + 并行只读调用 + 流式输出
security  沙箱越界 / 危险命令 / 无审批 fail-closed / 大输出落盘
multi     子代理 + workflow + 完成通知（各自独立会话）
resume    崩溃尾部修复（有 tool/call 没有 result）
mcp       内存 MCP server + 远端工具注册
longrun   目标状态机 / 定时补发 / 跨会话检索
```

---

## 安装

### 方式一：Windows 一键安装（推荐给最终用户）

不需要管理员权限。默认安装到 `%LOCALAPPDATA%\PorterAI`，也可以用 `-Prefix` **自选安装目录**（例如 D 盘，很多人会这样选）：

```powershell
# 自定义目录（推荐：装到 D 盘等非系统盘）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Prefix "D:\Tools\PorterAI"

# 使用默认目录（C 盘用户目录）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

脚本会检查 Node、把包安装到指定目录、把该目录加入**用户级** PATH，并执行 `porterai --version` 自检。
`install.cmd` 是批处理包装器（**不是 .exe**），双击会使用默认 C 盘目录；要装 D 盘请用上面的命令行。

其它参数：

```powershell
.\scripts\install.ps1 -InstallNode                 # 缺 Node 时用 winget 装 LTS
.\scripts\install.ps1 -NoPath                      # 不改 PATH，用完整路径调用
.\scripts\install.ps1 -Prefix "D:\Tools\PorterAI" -Force  # 升级/重装到同一目录
```

卸载：用**同一个** `-Prefix`：

```powershell
.\scripts\uninstall.ps1 -Prefix "D:\Tools\PorterAI"
```

不会删除各项目里的 `.porterai/` 会话数据。

> 目前**不提供 `.exe` 安装包**。Windows 可选 PowerShell 安装器、npm 或源码三种方式；
> 需要带文件夹选择器的图形化安装器，可以后续用 Inno Setup / WiX 打包（见 [FAQ](docs/faq.md#有-exe-安装包吗)）。

### 方式二：npm

```powershell
npm install -g porterai-harness
porterai --version
```

> 如果 npm 上还没有这个包（刚把仓库上传），先用方式一/方式三，或从 GitHub 安装：
> `npm install -g github:grenouille-tony/porterai-harness`。发布后即可直接 `npm i -g`。

要求 **Node.js ≥ 20.11**（推荐 22 LTS）。macOS / Linux 同样适用。

### 方式三：从源码

```bash
git clone https://github.com/grenouille-tony/porterai-harness.git
cd porterai-harness
npm ci
npm run build
npm test
node dist/cli/main.js --version
```

> 安装慢？国内可加镜像：`npm install -g porterai-harness --registry=https://registry.npmmirror.com`。

---

## 第一次使用

```powershell
cd D:\my-project
porterai init                                  # 生成配置、PORTERAI.md、示例技能
$env:DEEPSEEK_API_KEY="sk-..."                 # 或：porterai auth set
porterai doctor                                # 环境体检
porterai run "读一下 README，总结这个项目并列出 3 个改进点"
porterai serve                                 # 打开 http://127.0.0.1:5678
```

`porterai init` 生成的东西：

```text
porterai.config.json     组合文件：模型、沙箱、插件、MCP、压缩、并发
PORTERAI.md              给 agent 的项目说明（会自动进系统提示词）
.env.example             密钥模板（真实 .env 已被 .gitignore）
skills/example/SKILL.md  一个可直接改的技能
.porterai/               会话、日志、落盘、目标、定时（已 gitignore）
```

---

## 它包含哪些能力

### 1. Agent 循环与上下文

- **事件日志驱动**：`turn/*`、`step/*`、`message`、`tool/*`、`compaction/*`、`approval/*` 全部追加写入 `session.v1.jsonl`。
- **surface 投影**：压缩和运行时上下文刷新用 `replace` 遮蔽旧节点，旧事件仍可审计。
- **上下文压缩**：接近 token 预算时真的再调一次模型写摘要；失败自动降级模板，不拖垮整轮。
- **运行时上下文**：时间、目录、文件数每步刷新，作为可替换的 user 消息，不污染系统提示词缓存。
- **崩溃修复**：`resume` 会检测未闭合的调用，补记"结果未知/未开始"，而不是假装成功。

### 2. 工具与安全边界

内置工具：

| 工具 | 作用 | 关键约束 |
|---|---|---|
| `read_file` | 读文本（分页） | 读不存在的路径 = 确认不存在 |
| `write_file` | 原子写（tmp + rename） | **必须先读过**该路径 |
| `edit_file` | 精确替换 | 必须唯一；改前必读 |
| `list_dir` / `glob` / `grep` | 浏览与检索 | 输出有上限；跳过 `.git`/`node_modules` |
| `run_cmd` | PowerShell / bash | 危险命令拒绝，敏感命令转审批，超时杀进程树 |
| `web_fetch` | 网页转文本 | SSRF 防护（拒绝私网/回环），大小与超时限制 |
| `todo_write` | 计划板 | 变化写入 `todo/updated` 事件 |
| `memory_search` | 跨会话检索证据 | 返回 `sessionId` + 原文片段 |
| `skill` | 按需加载技能正文 | 渐进披露，提示词只放摘要 |

多智能体工具：`bg_task`、`job_list`、`job_output`、`job_kill`、`subagent`、`wait_agent`、`list_agents`、`cancel_agent`、`workflow`。

安全模型（默认值）：

```text
sandbox = workspace-write     只能改工作目录；.git 与 .porterai 受保护
approval = auto               危险命令硬拒绝；敏感命令转人工；没有审批通道 → 拒绝
server  = 127.0.0.1           绑定非回环地址必须设置 token
secrets = 参数/日志/配置输出脱敏；疑似真实凭据直接拒绝
```

详见 [docs/security.md](docs/security.md)。

### 3. 扩展：插件 / 技能 / MCP

- **插件**：一个导出 `{ name, apply(host) }` 的本地 `.mjs` 或 npm 包，可加工具、策略、提示词段落、技能目录。
- **技能**：一个目录 + 带 frontmatter 的 `SKILL.md`；提示词只放名字与描述，正文按需加载。
- **MCP**：stdio JSON-RPC，支持 initialize / 分页 tools-list / tools-call；远端工具自动获得校验、沙箱、超时与落盘。

示例在 [`examples/`](examples/)：

```powershell
Copy-Item examples\porterai.config.json porterai.config.json
porterai capabilities   # 看到 word_count 工具、code-review 技能、echo MCP
```

### 4. 多智能体与长时运行

- **spawn / fork 子代理**：独立会话与独立观测；父日志只留一条结果；完成通知在下一步自动注入。
- **workflow**：脚本里 `agent()` / `parallel()` / `pipeline()` 扇出，受并发上限约束。
- **后台任务**：耗时命令后台跑，完成通知注入，可查询/终止。
- **目标（goal）**：持久化状态机（active / paused / blocked / complete），轮次显式计数；模型用 `update_goal` 结束或报告受阻。
- **定时（schedule）**：RRULE 子集（MINUTELY/HOURLY/DAILY/WEEKLY + BYHOUR/BYMINUTE/BYDAY），停机后**补记** missed。
- **记忆（memory）**：JSON 倒排索引（英文词 + 中文二元组），返回带会话 id 的证据片段。
- **daemon**：单实例锁 + 固定 tick，把定时与目标接成后台循环。

### 5. 产品化前端与可观测性

- Web UI：会话列表、消息流、可折叠工具卡片、计划进度、流式输出、停止、审批弹窗、能力面板、深色/浅色/跟随系统主题、运行设置面板、Token 用量。
- 推/拉分离：SSE 只推"有新事件/新 token/审批请求"，渲染数据永远来自 `/api/sessions/:id` 投影。
- 结构化日志：`.porterai/logs/harness-YYYY-MM-DD.jsonl`（自动脱敏）。
- `doctor`：Node、目录可写、配置来源、API key、能力装配、会话完整性、daemon 锁，一次查清。
- `inspect` / `replay` / `project`：不调用模型就能复盘一轮到底发生了什么。

---

## 架构

```text
入口层
  CLI  ·  Web UI (HTTP + SSE)  ·  Daemon (定时 / 目标)
        │
        ▼
组合根
  PorterAI（src/app.ts）
  配置 → 注册表 → 插件 / 技能 / MCP → 记忆
        │
        ▼
会话层
  SessionRuntime（src/runtime.ts）
  模型适配器 · 工具注册表 · 流水线 · 提示词 · 观测 · 计划板
        │
        ▼
循环层
  runTurn（src/core/loop.ts）
  步进 → 收割通知 → 刷新上下文 → 压缩 → 调模型 → 执行工具
        │
        ├──────────────────┬────────────────────┐
        ▼                  ▼                    ▼
  SessionLog          LLM Adapter          ToolPipeline
  事件 + surface      流式 / 重试           校验 / 沙箱 / 审批
        │                                    │
        ▼                                    ▼
  Projection                            内置工具 / MCP
  UI / CLI 视图                         插件 / 技能 / 子代理
```

| 层 | 负责什么 | 关键位置 |
|---|---|---|
| 入口 | 三种使用方式共用同一套循环 | `src/cli/`、`src/server/`、`src/longrun/daemon.ts` |
| 组合根 | 读配置，把工具/插件/技能/MCP/记忆装配起来 | `src/app.ts` |
| 会话 | 一次会话的适配器、注册表、流水线、提示词与观测 | `src/runtime.ts` |
| 循环 | 步进、通知、上下文、压缩、模型调用、工具分组 | `src/core/loop.ts` |
| 账本 | 事件日志、surface、投影、压缩、恢复 | `src/core/session.ts`、`persistence.ts`、`projection.ts` |
| 边界 | 参数校验、沙箱、命令策略、审批、超时、落盘 | `src/core/pipeline.ts`、`src/security/` |
| 能力 | 内置工具、插件、技能、MCP、子代理、长时运行 | `src/tools/`、`src/ext/`、`src/multi/`、`src/longrun/` |

更完整的模块表、事件流与持久化格式见 [docs/architecture.md](docs/architecture.md)。

### 一次工具调用的完整路径

```text
模型返回 tool_calls
  → loop 先写 tool/call（执行前记录）
  → 参数校验（INVALID_ARGS）
  → pre 策略：sandbox / command / secret / strict approval
  → ask？→ 审批通道；没有通道则 fail-closed
  → 工具体（写前必读、原子写、进程树清理）
  → post 策略（大输出落盘）
  → tool/result 落日志
  → 模型看到的是结构化结果（含错误码），而不是异常
```

---

## CLI 速查

```text
porterai [run] [任务...]        新建会话跑一轮
porterai chat                   交互式对话
porterai resume <id> [任务...]  恢复会话（自动修复崩溃尾部）
porterai serve [--port 5678]    启动 Web UI
porterai sessions               列出会话
porterai replay <id>            重放对话（不调用模型）
porterai inspect <id>           事件表 + surface + 用量
porterai project <id>           打印 UI 投影
porterai prompt                 查看分段系统提示词
porterai capabilities           工具/技能/插件/MCP 及来源
porterai config                 生效配置（密钥脱敏）
porterai doctor                 环境体检
porterai init [目录]            初始化工作区
porterai demo [场景]            离线演示
porterai goal ...               跨轮目标
porterai schedule ...           定时任务
porterai memory ...             记忆检索/重建
porterai daemon [--goals]       后台循环
porterai auth <set|status|clear>
```

完整参数、退出码与示例见 [docs/cli.md](docs/cli.md)。

---

## 配置

优先级（低 → 高）：

```text
默认值 < ~/.porterai/config.json < <project>/porterai.config.json < 环境变量 < CLI 参数
```

最小配置：

```json
{
  "provider": "deepseek",
  "model": "deepseek-chat",
  "sandbox": "workspace-write",
  "approval": "auto",
  "compaction": { "enabled": true, "maxContextTokens": 60000, "keepTail": 8 },
  "multiAgent": { "enabled": true, "maxConcurrent": 4, "maxDepth": 2 },
  "memory": { "enabled": true },
  "skillsDirs": ["skills"],
  "plugins": [],
  "mcpServers": []
}
```

支持任意 OpenAI 兼容端点：

```json
{ "provider": "ollama", "model": "qwen2.5-coder:14b", "baseUrl": "http://127.0.0.1:11434/v1" }
```

完整字段见 [docs/configuration.md](docs/configuration.md)。

---

## 与常见 agent 实现方式的差异

| 维度 | 常见 agent 框架 | PorterAI Harness |
|---|---|---|
| 定位 | 库 / SDK | **可直接用的产品**（CLI + Web + daemon） |
| 事件模型 | 消息数组 | **只追加事件日志 + surface 投影** |
| 工具安全 | 靠提示词/人工 | 沙箱 + 命令策略 + 审批 fail-closed |
| 扩展 | 代码级 hook | 插件 / 技能 / MCP 三条路径 |
| 多智能体 | 简单并行 | 独立会话、并发上限、深度上限、完成通知 |
| 长时运行 | 自己接 cron | 目标 + 定时 + 记忆 + daemon |
| 工程化 | 视项目而定 | 类型检查、75 测试、CI、安装器、doctor |

PorterAI 选择的是"单进程、零运行时依赖、可读、可诊断"的取舍；每个选择的理由见
[docs/design-decisions.md](docs/design-decisions.md)。

---

## 项目结构

```text
porterai-harness/
├─ src/
│  ├─ cli/            命令、参数、终端 UI
│  ├─ core/           事件、会话、循环、流水线、提示词、压缩、投影
│  ├─ llm/            OpenAI 兼容适配器（流式/重试）、离线适配器
│  ├─ tools/          文件、命令、网页、计划、记忆、技能工具
│  ├─ security/       沙箱、观测门禁、策略、审批、脱敏、落盘
│  ├─ ext/            注册表、插件、技能、MCP 客户端/桥接
│  ├─ multi/          后台任务、子代理、workflow、多智能体工具
│  ├─ longrun/        目标、定时、记忆索引、daemon
│  ├─ server/         HTTP + SSE
│  ├─ app.ts          组合根（能力装配）
│  ├─ runtime.ts      会话运行时（连接 app 与 session）
│  └─ index.ts        库入口
├─ web/               无构建步骤的 Web UI（原生 ESM）
├─ test/              75 个确定性用例（+1 个 MCP stdio 集成用例）
├─ examples/          插件、技能、MCP server 示例
├─ scripts/           安装器、构建、冒烟、发布
└─ docs/              架构、CLI、配置、安全、扩展、ADR
```

---

## 开发与验证

```powershell
npm ci
npm run typecheck        # tsc --noEmit
npm test                 # build + node:test（75 个确定性用例，约 2 秒）
node scripts/smoke.mjs   # 真实 CLI：version / doctor / demo
npm run build            # dist + 类型声明
```

CI 在 **Windows + Ubuntu × Node 20/22** 上跑类型检查、测试、打包 dry-run，并在 Windows 上验证安装器。

测试覆盖：参数校验、沙箱（含 junction 逃逸）、会话锁/崩溃修复、流水线（审批/超时/落盘）、
压缩边界、投影、多智能体、MCP、插件、技能、目标/定时/记忆、HTTP/SSE/鉴权。

---

## 路线图

- [ ] 流式 usage 精确计量（provider 支持 `stream_options` 时）
- [ ] SQLite 会话索引与全文检索（替换线性 scan + JSON 倒排）
- [ ] 审批全局通知与移动端确认
- [ ] Windows 服务 / 计划任务安装（`porterai service install`）
- [ ] 插件签名与权限清单（把"受信任代码"变成可验证的）
- [ ] 多 provider 原生适配（Anthropic / Gemini）
- [ ] Web UI 的会话搜索、导出与多工作区

---

## 文档

| 文档 | 内容 |
|---|---|
| [快速开始](docs/getting-started.md) | Windows 安装、密钥、第一个任务、常见问题 |
| [架构](docs/architecture.md) | 模块、事件流、持久化、扩展点 |
| [CLI](docs/cli.md) | 所有命令与参数 |
| [配置](docs/configuration.md) | 字段、优先级、provider |
| [工具](docs/tools.md) | 每个工具的参数、错误码与使用建议 |
| [安全](docs/security.md) | 威胁模型、沙箱、审批、密钥、SSRF、限制 |
| [扩展](docs/extensions.md) | 插件、技能、MCP 的接入 |
| [多智能体](docs/multi-agent.md) | 子代理、任务、workflow |
| [长时运行](docs/long-running.md) | 目标、定时、记忆、daemon |
| [Web UI 与 API](docs/http-api.md) | 前端、HTTP 路由、SSE 事件 |
| [设计取舍](docs/design-decisions.md) | 为什么这样做（ADR） |
| [开发](docs/development.md) | 构建、测试、CI、发布、加工具 |
| [FAQ](docs/faq.md) | 常见错误与排查 |

---

## 许可

MIT。见 [LICENSE](LICENSE)。

PorterAI Harness 的代码与文档由项目贡献者维护。

> 安全提示：PorterAI 是**进程内** agent，不是操作系统级沙箱。插件与 MCP server 是受信任代码，
> 拥有当前用户权限。不要加载来路不明的插件，也不要把 `sandbox` 设为 `danger-full-access` 跑不可信任务。
> 细节见 [SECURITY.md](SECURITY.md)。
