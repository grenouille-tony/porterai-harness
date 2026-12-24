# CLI 参考

> 所有命令都可以在任意目录运行；`--cwd` 指定工作目录，默认当前目录。

```text
porterai <command> [args] [flags]
```

## 全局选项

| 选项 | 说明 |
|---|---|
| `--config=PATH` | 指定配置文件（默认 `./porterai.config.json`） |
| `--cwd=PATH` / `--workspace=PATH` | 工作目录（默认当前目录） |
| `--provider=ID` | `deepseek`、`openai`、`openrouter`、`ollama`、`lmstudio`、`vllm`、`custom`、`mock` |
| `--model=NAME` | 模型名 |
| `--base-url=URL` | 自定义 OpenAI 兼容端点 |
| `--sandbox=MODE` | `read-only` / `workspace-write` / `danger-full-access` |
| `--approval=MODE` | `auto` / `strict` / `off` |
| `--read-only` | 等价 `--sandbox=read-only` |
| `--danger` | 等价 `--sandbox=danger-full-access` |
| `--approve` | 自动批准所有 `ask`（CI/演示；谨慎） |
| `--mock` | 离线模式，不调用真实模型 |
| `--max-steps=N` | 单轮最大步数 |
| `--timeout=MS` | 单次工具执行超时 |
| `--no-stream` | 关闭流式输出 |
| `--verbose` | 打印流水线阶段、保留 demo 临时目录 |
| `--json` | 抑制人类可读装饰（实验性，不是稳定 schema） |
| `--session=<id>` | 配合 `run`：在已有会话里继续 |
| `--port` / `--host` / `--token` | Web 服务参数 |
| `--open` | `serve` 启动后尝试打开浏览器 |
| `--rounds=N` | `goal run` 的轮数上限 |
| `--tick=MS` | `daemon` 扫描间隔（默认 30000） |
| `--goals` | `daemon` 同时推进 active 目标 |
| `--yes` | `init` 覆盖已存在文件 |

## 命令

### `run`（默认命令）

```powershell
porterai run "读一下 README 并总结"
porterai "读一下 README 并总结"          # 省略 run
porterai run --session s-... "继续修测试"
```

行为：

- 新建会话（或用 `--session` 恢复）；
- 检测未闭合 turn 并自动修复；
- 流式输出助手文本；工具调用以 `→` / `✓` / `✗` 行显示；
- 结束打印步数、token、耗时；
- 退出码：正常 0；运行失败 1；Ctrl+C 130。

### `chat`

```powershell
porterai chat
```

命令：`/new`、`/session`、`/sessions`、`/prompt`、`/cancel`、`/help`、`/exit`。
第一次 Ctrl+C 取消当前轮，第二次退出。

### `resume`

```powershell
porterai resume s-20261212-161500-5d7k
porterai resume s-... "继续，先跑测试"
```

打开已有会话（拿文件锁）、修复崩溃尾部、再跑一轮。若会话正被 Web 占用，会返回
`SESSION_LOCKED`；先关闭占用方或等 Web 空闲释放。

### `start`

```powershell
porterai start
```

一键启动 Web UI 并尝试打开浏览器。没有 `--cwd` 且没有设置 `PORTERAI_WORKSPACE` 时，
会使用页面「运行设置」最后一次保存的工作区；不再需要手动改启动参数。

### `serve`

```powershell
porterai serve
porterai serve --port 6000
porterai serve --host 0.0.0.0 --token "long-random-token"
```

启动 Web UI。默认 `127.0.0.1:5678`。绑定非回环地址必须提供 token，否则启动失败。

### `sessions` / `list`

```powershell
porterai sessions
porterai sessions --verbose   # 含子代理会话
```

### `replay` / `inspect` / `project`

```powershell
porterai replay s-...     # 从日志投影出对话
porterai inspect s-...    # 事件表、surface、遮蔽、用量
porterai project s-...    # 与 Web 相同的视图模型
```

三个命令都**不调用模型**、不拿写锁，适合排障。

### `prompt`

```powershell
porterai prompt
```

打印分段系统提示词（identity、内置插件 `ui:deliverable-file-references` 以及按需出现的
`tool:read` / `tool:write` / `tool:edit` / `tool:shell` / `tool:web_search` / `tool:web_fetch` / `tool:background` /
`tool:subagent` / `tool:workflow` 等工具 section）及字符数。
项目说明（`PORTERAI.md` / `AGENTS.md`）和技能目录现在作为 user-role 上下文消息注入，不在系统
提示词里；可在会话轨迹页查看。此命令用于确认当前工具对应的指导是否按预期进入。

### `capabilities`

```powershell
porterai capabilities
```

按类别列出工具（含来源：builtin / plugin / mcp / multi）、技能、插件、MCP 连接状态、压缩/并发/记忆参数。

### `config`

```powershell
porterai config
```

打印生效配置、合并顺序、告警、可用 provider。API key 脱敏。

### `doctor`

```powershell
porterai doctor
```

检查 Node、平台、目录可写、配置、API key、能力装配、会话完整性、daemon 锁。
失败退出码 1。适合作为部署/CI 的第一步。

### `init`

```powershell
porterai init
porterai init D:\new-project
porterai init --yes          # 覆盖已有文件
```

生成配置、`PORTERAI.md`、`.env.example`、示例技能，并把 `.porterai/`、`.env` 加进 `.gitignore`。

### `demo`

```powershell
porterai demo                    # 全部场景
porterai demo tour
porterai demo security
porterai demo multi
porterai demo resume
porterai demo mcp
porterai demo longrun
```

全部离线，临时目录结束后清理；`--verbose` 保留目录便于查看。

### `goal`

```powershell
porterai goal create "整理 30 天销售数据并给出环比结论"
porterai goal list
porterai goal show goal-1
porterai goal run goal-1 --rounds 3
porterai goal update goal-1 blocked "缺少上周出库数据"
porterai goal update goal-1 complete
```

`goal run` 会：

1. 绑定/创建一个会话；
2. 每轮注入"继续推进目标"的提示；
3. 模型用 `update_goal` 标记 complete/blocked/paused；
4. 达到轮数上限或状态不再 active 时停止。

### `schedule`

```powershell
porterai schedule add "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" "汇总昨日提交"
porterai schedule add "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=18" "发周报" --session s-...
porterai schedule list
porterai schedule disable sched-1
porterai schedule enable sched-1
porterai schedule remove sched-1
```

支持的 RRULE 子集：

```text
FREQ=MINUTELY|HOURLY|DAILY|WEEKLY
INTERVAL=n
BYHOUR=9,18        （DAILY / WEEKLY）
BYMINUTE=0,30      （DAILY / WEEKLY）
BYDAY=MO,TU,...    （仅 WEEKLY）
```

时间按主机本地时区计算。停机后恢复会补记 `missed` 次数（一条规则一次 tick 只跑一次，
但 `nextAt` 会推进到未来，避免雪崩）。

### `memory`

```powershell
porterai memory search "退款政策"
porterai memory reindex
porterai memory stats
```

检索返回 `sessionId` + 角色 + 原文片段。索引是 JSON 倒排（英文词 + 中文二元组），
每轮结束会增量索引当前会话。

### `daemon`

```powershell
porterai daemon
porterai daemon --goals
porterai daemon --tick 10000
```

单实例锁 `.porterai/daemon.lock`；定时到点执行；`--goals` 时每 tick 最多推进一个 active 目标一轮。
Ctrl+C / SIGTERM 优雅退出。

### `auth`

```powershell
porterai auth set            # 交互输入
porterai auth set sk-...     # 直接传（会留在 shell 历史）
porterai auth status
porterai auth clear
```

凭据写 `~/.porterai/credentials.json`（权限 0600）。

### `version` / `help`

```powershell
porterai --version
porterai help
```

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功（含 `max-steps`/`aborted` 这类正常结束） |
| 1 | 配置/运行/检查失败 |
| 130 | 用户 Ctrl+C 强制退出 |

## 环境变量

| 变量 | 作用 |
|---|---|
| `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `OPENROUTER_API_KEY` | provider 凭据 |
| `PORTERAI_API_KEY` | 通用凭据（优先级高于 provider 特定变量） |
| `PORTERAI_PROVIDER` | provider |
| `PORTERAI_MODEL` / `LLM_MODEL` | 模型 |
| `PORTERAI_BASE_URL` / `LLM_BASE_URL` | 端点 |
| `PORTERAI_SANDBOX` | 沙箱模式 |
| `PORTERAI_APPROVAL` | 审批模式 |
| `PORTERAI_MAX_STEPS` | 最大步数 |
| `PORTERAI_TOOL_TIMEOUT_MS` | 工具超时 |
| `PORTERAI_STREAM=0` | 关闭流式 |
| `PORTERAI_FSYNC=0` | 关闭每条事件 fsync（更快，崩溃可能丢最后几条） |
| `PORTERAI_LOG_LEVEL` | debug/info/warn/error |
| `PORTERAI_CONFIG` | 配置文件路径 |
| `PORTERAI_WORKSPACE` | 工作目录 |
| `PORTERAI_STATE_DIR` | 状态目录（默认 `<cwd>/.porterai`） |
| `PORTERAI_HOME` | 用户目录（默认 `~/.porterai`） |
| `PORTERAI_SERVER_TOKEN` | Web token |
| `PORTERAI_DEBUG=1` | 打印完整错误堆栈 |
