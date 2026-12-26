# 架构

> 一份能让新同事在 30 分钟内看懂"请求怎么走、状态存在哪、扩展点在哪"的说明。

## 设计原则

1. **日志是唯一真相，模型历史是投影**：任何模型看到的内容都必须能从磁盘上的事件重建。
2. **失败是结果，不是异常**：工具失败、策略拒绝、超时都变成带错误码的 `tool/result` 交给模型。
3. **组合优于编码**：工具、策略、提示词、技能、MCP 都注册进注册表；主循环不认识具体能力。
4. **失败即关闭**：没有审批通道时，`ask` 一律拒绝；沙箱默认只允许工作目录。
5. **可诊断**：每个能力带来源，每个会话可 inspect/replay，配置能打印合并顺序。

## 模块地图

| 层 | 路径 | 职责 |
|---|---|---|
| 入口 | `src/cli/` | 参数解析、命令、终端 UI、审批通道 |
| 入口 | `src/server/` | HTTP 路由、SSE、token 鉴权、静态资源 |
| 入口 | `src/longrun/daemon.ts` | 后台 tick、单实例锁 |
| 组合根 | `src/app.ts` | 读配置 → 建注册表 → 插件 → 技能 → MCP → 记忆 |
| 运行时 | `src/runtime.ts` | 一个会话的适配器/注册表/流水线/提示词/观测 |
| 循环 | `src/core/loop.ts` | 步进、通知收割、上下文刷新、压缩、工具分组 |
| 账本 | `src/core/session.ts`、`persistence.ts` | 事件、surface、JSONL、锁、崩溃修复 |
| 边界 | `src/core/pipeline.ts`、`src/security/` | 校验、策略、审批、超时、落盘、沙箱 |
| 能力 | `src/tools/`、`src/ext/`、`src/multi/` | 内置工具、插件、技能、MCP、子代理 |
| Web | `src/web/` | 搜索 provider（DeepSeek/Tavily）、HTTP fetch、重试/缓存、统一 service |
| 消费 | `src/core/projection.ts` | 事件 → UI 视图模型（纯函数） |

## 一次任务的生命周期

```text
用户
  │ 任务文本
  ▼
CLI / Web
  │ run(task)
  ▼
SessionRuntime
  │ adapter + tools + prompt + compaction
  ▼
runTurn（每个 step）
  1. 写 turn/start、step/start
  2. 收割 job-notice；按需追加 runtime-context 与 time-context
  3. 需要时写 compaction/*
  4. 调 LLM adapter：messages + tools
     ← text / tool_calls / usage
  5. 写 assistant/message
  6. 有工具调用？
     ├─ 是
     │   写 tool/call（执行前记录）
     │   → ToolPipeline：校验 / 沙箱 / 审批 / 超时
     │   → 写 tool/result
     └─ 否
         写 turn/end completed
  │
  ▼
CLI / Web 收到 TurnResult
```

| 参与者 | 职责 |
|---|---|
| `SessionRuntime` | 一次会话的适配器、工具注册表、流水线、提示词 |
| `runTurn` | 推进一步：通知、上下文、压缩、模型调用、工具执行 |
| `SessionLog` | 只追加事件；模型历史和 UI 视图都从它投影 |
| `ToolPipeline` | 参数校验、沙箱/命令策略、审批、超时、后置落盘 |
| `LLM adapter` | 把内部消息翻译成厂商协议，返回文本/工具调用/用量 |

> 一次 step 的边界是“一次模型请求 + 一批工具调用”；压缩和通知都在 step 开头处理。

## 事件模型

### 事件类型

| 类别 | 事件 | 进 surface？ |
|---|---|---|
| 轮次 | `turn/start`、`turn/end` | 否 |
| 步 | `step/start`、`step/end` | 否 |
| 消息 | `system/message`、`user/message`、`assistant/message`、`tool/result` | **是** |
| 工具 | `tool/call` | 否（执行前记录，供审计/配对） |
| 请求快照 | `request/header`（provider/model/完整工具定义） | 否（仅首次及变化时记录） |
| 请求边界 | `request`（requestId、turn/step、headerSeq） | 否（每次模型调用前记录） |
| 计划 | `todo/updated` | 否 |
| 本轮改动 | `workspace/changes`（每轮结束的 git 工作区快照摘要） | 否 |
| 审批 | `approval/requested`、`approval/decided` | 否 |
| 提问 | `question/requested`、`question/answered` | 否 |
| 压缩 | `compaction/prune`、`compaction/start`、`compaction/summary`、`compaction/end` | 否 |
| 替换 | 消息事件可带 `surfaceOp: replace` | — |

### surface 是什么

消息历史不是"所有消息事件"，而是 **surface 节点序列**：

```text
节点:  [system] [user1] [assistant1] [tool1] [user2]
压缩:  replace(user1 .. tool1) → 新节点 [checkpoint]
结果:  [system] [checkpoint] [user2]
```

被遮蔽的事件仍在日志里（可审计），但不再进入模型历史。压缩摘要本身是一条
`user/message`（source=`compact-checkpoint`），所以"模型可见即已记录"。

`system/message` 可带 sections 快照，供 `GET /api/sessions/:id/trajectory` 分段展示。
系统提示词变化时，新事件用 `surfaceOp: replace` 替换旧 system 节点，因此模型历史只保留当前版本，
而原始日志仍保留旧版本供轨迹对比。

轨迹投影 `projectTrajectory` 支持按 `seq` 窗口分页（`limit` / `from` / `before`）：HTTP 接口
默认只返回最新一页（50 条），Web UI 通过 `before` 游标按需加载更早的历史，并用 `from`
刷新已经加载的区间；`hasMore` / `nextBefore` 由完整投影计算，保证分页结果与全量投影一致。

### 运行时上下文

动态信息不是系统提示词（系统提示词要稳定以命中前缀缓存），而是追加的 `user/message`：

- `runtime-context`：工作目录、沙箱/审批模式、模型、平台等运行事实，只在内容变化时追加新快照；
- `instructions-context`：`PORTERAI.md` / `AGENTS.md` 等项目说明，只在内容变化时追加新快照；
- `skills-context`：可用技能目录，只在内容变化时追加新快照；
- `time-context`：时间采样，首次注入，之后距离上次注入超过默认 10 分钟才追加，不每步写历史。

这些快照都只追加、不改写旧消息，保证模型请求的前缀缓存稳定；压缩遮蔽后，
`runtime-context` / `instructions-context` / `skills-context` 会在下一次请求前重新注入。

## 持久化

```text
.porterai/
├─ sessions/<id>/session.v1.jsonl   header + 事件，一行一条 JSON
├─ sessions/<id>/session.lock       进程锁（pid/host/startedAt）
├─ logs/harness-YYYY-MM-DD.jsonl    结构化日志（脱敏）
├─ spill/<session>/<call>.txt       大输出落盘
├─ memory/index.json                记忆倒排索引
├─ goals.json                       目标状态机
├─ schedules.json                   定时任务
└─ daemon.lock                      单实例锁
```

首行 header：

```json
{"type":"header","format":1,"sessionId":"s-20261212-161500-5d7k","createdAt":1765...,"cwd":"D:\\proj","app":"porterai-harness","version":"0.1.0"}
```

崩溃处理：

- 最后一行写一半 → 读取时丢弃，`tornTail=true`；
- 有 `tool/call` 没有 `tool/result` → `openTail()` 识别，`repair()` **追加**
  "结果未知/未开始"的错误结果并闭合 step/turn；
- 中间行损坏 → 大声失败（不猜测、不重写）；
- 同一会话同时只允许一个写者（锁），旧锁的 pid 已死则可接管。

> 为什么不用数据库？单进程、数据保存在本地、可直接用记事本/grep 看，是当前规模下最好的调试体验。
> 规模上来后计划换 SQLite 索引，但事件文件仍是真相。

## 工具流水线

```text
lookup → validate → pre waterfall → [approval] → execute(+timeout) → post waterfall → observers
```

- **waterfall**：每个钩子必须调用 `next()` 才继续；不调用等于短路（刻意设计）。
- **deny 不执行工具体**，但仍返回 `isError` 结果，模型能看到原因并改正。
- **超时**由外面 race，到点返回 `TOOL_TIMEOUT` 并 abort 信号（子进程会被杀）。
- **写前必读**在工具体里检查（Observation），不是策略：它需要文件系统状态。
- **大输出落盘**是 post 策略：替换内容为预览 + locator，避免后续每轮都为它付费。

## 并发模型

- 同一会话同一时刻只跑一轮（`SessionRuntime` 有 running 标志）。
- 一轮内：连续的 **并发安全** 工具进同一组（组内最多 N 个），独占工具自成一组；
  组间串行，结果按调用顺序落账。
- 子代理有独立并发上限（默认 4）与深度上限（默认 2）；子代理不继承 subagent/workflow，避免递归。
- 后台任务/子代理完成不是轮询，而是"结算集合" → 下一步开头注入 `job-notice`。

## 上下文压缩

触发条件：

```text
估算 token > (contextWindowTokens ?? maxContextTokens) - reserveTokens
```

估算：ASCII 约 4 字符/token，CJK 约 1 字符/token（保守高估）。
已知模型使用实际上下文窗口，未知模型回退到 `maxContextTokens`；触发后先裁剪超大工具结果，
再决定是否需要摘要。
切点规则：

1. 系统提示词永不压；
2. 保留最近 `keepTail` 条；
3. 保留的第一条不能是孤立 `tool/result`（否则厂商协议拒绝）；
4. 压缩失败不改历史（降级模板或直接跳过）。

## 扩展点

| 想加什么 | 放哪 | 是否改内核 |
|---|---|---|
| 一个工具 | 插件 `registerTool` 或内置 `src/tools/` | 否（插件）/ 可选（内置） |
| 一条安全策略 | 插件 `addPreHook` | 否 |
| 结果改写 | 插件 `addPostHook` | 否 |
| 一段系统提示词 | 插件 `addPromptSection`；工具 `promptSections` | 否 |
| 领域知识 | `skills/<name>/SKILL.md` | 否 |
| 外部系统工具 | MCP server | 否 |
| 换模型 | `provider` + `baseUrl` | 否 |
| 换 UI | 消费 `project()` + HTTP API | 否 |

## 已知限制（诚实清单）

- **不是 OS 级沙箱**：进程内 agent，拥有当前用户权限；插件/MCP 是受信任代码。
- **命令路径检查是保守近似**：显式外部路径会转审批，但 `run_cmd` 仍可能通过动态拼接绕过；强隔离要用容器/受限用户。
- **单进程**：没有多租户隔离；Web 的并发上限是 4 个会话轮次。
- **压缩是启发式**：token 估算不是精确 tokenizer；摘要质量取决于模型。
- **workflow 用 `node:vm`**：不是安全边界，只用于本地可信脚本。
- **SSRF 防护是尽力而为**：DNS 解析后校验 + 手动重定向；无法完全防御 DNS rebinding。
- **会话列表是线性扫描**：几千个会话以内没问题，更大规模需要索引。
- **流式 usage 可能缺失**：provider 不返回 usage 时标注 `≈` 估算值。

这些取舍的理由见 [design-decisions.md](design-decisions.md)。
