<div align="center">
  <img src="docs/assets/logo.svg" alt="PorterAI Harness" width="300" />
  <h1>PorterAI Harness</h1>
  <p>可自托管、事件溯源、可扩展的 AI coding agent harness</p>

  <p>
    <a href="https://github.com/grenouille-tony/porterai-harness/actions/workflows/ci.yml">
      <img alt="CI" src="https://img.shields.io/github/actions/workflow/status/grenouille-tony/porterai-harness/ci.yml?branch=main&style=flat-square" />
    </a>
    <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D20.11-3c873a?style=flat-square" />
    <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-4b5563?style=flat-square" />
    <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
    <img alt="Runtime dependencies" src="https://img.shields.io/badge/runtime%20deps-0-success?style=flat-square" />
  </p>

  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#能力">能力</a> ·
    <a href="#架构">架构</a> ·
    <a href="#开发">开发</a> ·
    <a href="docs/README.md">文档</a> ·
    <a href="README.en.md">English</a>
  </p>
</div>

---

## 概述

PorterAI Harness 是一个可自托管的 AI coding agent harness。它运行在你自己的工作区或服务器上，把模型输出转换成可审计的动作：读写文件、执行命令、调用 MCP 工具、委派子代理，并在多轮任务中持续推进目标。

项目自带 agent 运行所需的基础设施：事件日志、工具执行流水线、沙箱与审批、上下文压缩、插件/技能/MCP 扩展、CLI/Web 界面，以及目标、定时、后台任务等长时运行能力。运行时零第三方依赖，只需要 Node.js 20.11 或更高版本。

```text
模型输出 → 结构化工具调用 → 策略与审批 → 工具执行 → 事件日志 → 投影视图
```

## 能力

- **事件溯源会话**：所有 turn、step、工具调用、审批和压缩事件追加写入 `session.v1.jsonl`；消息历史由事件日志投影而来，可回放、检查与修复。
- **受控工具执行**：JSON Schema 参数校验 → 沙箱/命令/密钥策略 → 人工审批 → 超时与取消 → 大输出落盘 → 结构化工具结果。
- **文件与命令工具**：读写、精确编辑、多文件补丁、搜索、图片读取、前台/后台命令执行。
- **联网能力**：`web_search` 支持 DeepSeek Search API / Tavily，结果可去重、缓存、重试并展示来源；`web_fetch` 提供 SSRF 防护和逐跳重定向检查。
- **上下文管理**：按模型上下文窗口压缩历史，压缩前裁剪大工具结果；运行时上下文、时间采样和项目说明独立注入，避免破坏前缀缓存。
- **扩展机制**：本地插件、`SKILL.md` 技能、stdio MCP、自定义工具/策略/提示词段落。
- **多智能体与长时运行**：子代理、workflow、后台任务、目标、定时、记忆索引和 daemon。
- **可观测性**：Web UI 提供对话/轨迹视图、请求快照、工具卡片、搜索来源、文件预览和 token 用量；CLI 支持 `inspect`、`replay`、`project`。
- **工程基础**：TypeScript 严格检查、单元/集成测试、CI、文档链接检查、安装脚本和 `doctor` 体检。

## 快速开始

环境要求：

- Node.js `>= 20.11`
- Windows、macOS 或 Linux

在仓库根目录执行：

```bash
npm start
```

首次运行会自动安装依赖、构建并启动 Web UI，随后打开 <http://127.0.0.1:5678>。之后仍可使用同一条命令。

启动后可在页面右上角的 **运行设置** 中配置：

- API key
- 工作区
- Provider、模型和端点
- 沙箱权限与审批模式

设置保存后立即生效并刷新页面。也可以通过环境变量配置，例如在工作区的 `.env` 中设置 `DEEPSEEK_API_KEY`，或使用：

```bash
porterai auth set
```

首次使用建议先运行离线演示，不需要 API key：

```bash
node dist/cli/main.js demo
```

演示会覆盖文件工具、沙箱与审批、多智能体、崩溃恢复、MCP 和长时运行场景。

## 配置

配置文件按以下优先级合并（低 → 高）：

```text
默认值 < ~/.porterai/config.json < <workspace>/porterai.config.json < 环境变量 < CLI 参数
```

最小配置示例：

```json
{
  "provider": "deepseek",
  "model": "deepseek-chat",
  "sandbox": "workspace-write",
  "approval": "auto"
}
```

支持任意 OpenAI 兼容端点，也支持 DeepSeek、Tavily 等独立 Web 搜索 provider。完整字段和示例见 [配置文档](docs/configuration.md)。

## 工具与扩展

### 内置工具

| 类别 | 工具 |
|---|---|
| 文件 | `read_file`、`write_file`、`edit_file`、`apply_patch`、`list_dir`、`glob`、`grep`、`read_image` |
| 命令 | `run_cmd`、`bg_task`、`job_list`、`job_output`、`job_kill` |
| 网页 | `web_search`、`web_fetch` |
| 计划与交互 | `todo_write`、`ask_user_question` |
| 智能体 | `subagent`、`wait_agent`、`list_agents`、`cancel_agent`、`workflow` |
| 其他 | `memory_search`、`skill` |

工具通过统一的执行流水线运行：参数校验、策略检查、审批、超时与取消、输出落盘都由流水线统一处理，具体参数和错误码见 [工具文档](docs/tools.md)。

### 扩展方式

- **插件**：本地 `.mjs` 或 npm 包，可注册工具、策略、提示词段落和技能目录。
- **技能**：目录中的 `SKILL.md`；系统提示词只放名称和描述，正文按需加载。
- **MCP**：通过 stdio JSON-RPC 接入外部工具，自动获得参数校验、沙箱、超时和落盘能力。

示例见 [`examples/`](examples/)，接口说明见 [扩展文档](docs/extensions.md)。

## Web UI 与 CLI

Web UI 提供：

- 对话与轨迹双视图
- 系统提示词、工具定义、请求体快照
- 工具调用卡片、搜索来源卡片、本地文件引用预览
- 计划进度、审批弹窗、运行设置、能力面板
- GFM 表格 Markdown、流式输出与 token 用量
- 对话/轨迹历史的按需加载

CLI 提供完整的使用入口：

```text
porterai [run] [任务...]        新建会话并运行一轮
porterai chat                   交互式对话
porterai start                  启动 Web UI 并打开浏览器
porterai serve [--port 5678]    启动 Web UI 服务
porterai resume <id> [任务...]  恢复会话并修复崩溃尾部
porterai sessions               列出会话
porterai replay <id>            重放对话，不调用模型
porterai inspect <id>           查看事件、surface 和 token 用量
porterai project <id>           打印 UI 投影
porterai prompt                 查看分段系统提示词
porterai capabilities           查看工具、技能、插件、MCP
porterai config                 查看生效配置（密钥脱敏）
porterai doctor                 检查环境和配置
porterai demo [场景]            运行离线演示
```

完整命令、参数和退出码见 [CLI 文档](docs/cli.md)。

## 架构

```text
                 CLI / Web UI / Daemon
                          │
                          ▼
                 PorterAI 组合根（src/app.ts）
       配置 → 工具注册表 → 插件 / 技能 / MCP → 记忆
                          │
                          ▼
               SessionRuntime（src/runtime.ts）
       模型适配器 · 工具注册表 · 流水线 · 提示词 · 观测
                          │
                          ▼
               runTurn（src/core/loop.ts）
   步进 → 上下文注入 → 压缩 → 模型调用 → 工具执行
             │                              │
             ▼                              ▼
        SessionLog                     ToolPipeline
        事件 + surface                 校验 / 沙箱 / 审批 / 超时
             │                              │
             ▼                              ▼
        Projection             内置工具 / MCP / 插件 / 技能 / 子代理
```

| 层 | 职责 | 主要位置 |
|---|---|---|
| 入口 | CLI、Web、Daemon 共用同一套运行时 | `src/cli/`、`src/server/`、`src/longrun/` |
| 组合根 | 读取配置并装配工具、插件、技能、MCP、记忆 | `src/app.ts` |
| 会话 | 适配器、工具注册表、流水线、提示词、观测 | `src/runtime.ts` |
| 循环 | 步进、通知收割、上下文、压缩、模型和工具调度 | `src/core/loop.ts` |
| 事件账本 | 事件日志、surface、投影、压缩、恢复 | `src/core/session.ts`、`persistence.ts`、`projection.ts` |
| 安全边界 | 参数校验、沙箱、命令策略、审批、超时、脱敏、落盘 | `src/core/pipeline.ts`、`src/security/` |
| 能力 | 内置工具、Web provider、插件、技能、MCP、多智能体 | `src/tools/`、`src/web/`、`src/ext/`、`src/multi/` |

更完整的事件模型、持久化格式和扩展点见 [架构文档](docs/architecture.md)。

## 开发

```bash
npm ci
npm run typecheck
npm test
npm run build
node scripts/smoke.mjs
```

`npm test` 会构建项目并运行单元/集成测试；`node scripts/smoke.mjs` 通过真实 CLI 检查版本、`doctor` 和离线演示。CI 在 Windows 和 Ubuntu、Node 20/22 上运行类型检查、测试、文档链接检查和打包 dry-run，并包含 Windows 安装器 smoke test。

贡献前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)、[SECURITY.md](SECURITY.md) 和 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [快速开始](docs/getting-started.md) | 安装、配置密钥、第一个任务 |
| [架构](docs/architecture.md) | 模块、事件流、持久化、扩展点 |
| [CLI](docs/cli.md) | 全部命令和参数 |
| [配置](docs/configuration.md) | 配置字段、优先级、provider |
| [工具](docs/tools.md) | 每个工具的参数、错误码和使用建议 |
| [安全](docs/security.md) | 威胁模型、沙箱、审批、密钥、SSRF |
| [扩展](docs/extensions.md) | 插件、技能、MCP |
| [多智能体](docs/multi-agent.md) | 子代理、任务、workflow |
| [长时运行](docs/long-running.md) | 目标、定时、记忆、daemon |
| [Web UI 与 API](docs/http-api.md) | HTTP 路由、SSE、投影 |
| [设计取舍](docs/design-decisions.md) | 关键架构决策 |
| [开发](docs/development.md) | 构建、测试、CI、发布、添加工具 |
| [FAQ](docs/faq.md) | 常见问题和排查 |

## 许可

MIT，见 [LICENSE](LICENSE)。

> 安全提示：PorterAI 是进程内 agent，不是操作系统级沙箱。插件和 MCP server 以当前用户权限运行；不要加载不可信插件，也不要在 `danger-full-access` 下运行不可信任务。详见 [SECURITY.md](SECURITY.md)。
