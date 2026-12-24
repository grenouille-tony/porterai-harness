# 设计取舍（ADR）

> 这份文档记录"为什么不用另一个方案"，而不是"我用了什么"。
> 每条都按 Context / Decision / Consequences 写。

---

## ADR-1：事件日志是唯一真相，消息历史是投影

**Context**：agent 需要恢复、回放、审计、压缩、UI 实时更新。如果内存里维护一个
`messages[]`，崩溃就丢，压缩就不可逆，UI 与 CLI 会各自 fold 出不同结果。

**Decision**：所有事情先写事件（`turn/step/message/tool/compaction/approval`），
模型历史由 `SessionLog.deriveMessages()` 从 surface 投影；UI 由 `project()` 投影。

**Consequences**：

- 崩溃恢复、replay、inspect 都变成"读日志"；
- 压缩是"遮蔽 + 插入摘要"，旧事件仍可审计；
- 写放大（一条消息可能对应多条事件），但本地磁盘可接受；
- 需要严格的事件 schema 与 seq 连续性。

---

## ADR-2：压缩用 replace 遮蔽，而不是删除/改写

**Context**：上下文会超预算，但历史必须可信。直接删消息会让"为什么这么做"消失；
改写文件会让审计与回放对不上。

**Decision**：只追加，不改写。压缩写 `compaction/*` 事件，然后追加一条
`user/message(source=compact-checkpoint)`，带 `surfaceOp: replace(startSeq,endSeq)`，
把被遮蔽节点的 seq 全部列入 `sourceEventSeqs`。

**Consequences**：

- 日志可 grep、可审计；
- surface 重建需要按 seq 重放 replace；
- 摘要本身也占上下文（但远小于原文）；
- 切点必须避开"孤立 tool/result"，否则厂商协议拒绝。

---

## ADR-3：审批失败即关闭（fail-closed）

**Context**：`ask` 是"需要人判断"的调用。很多实现为了"跑得顺"在没有 UI 时默认放行，
这在无人值守场景等于没有审批。

**Decision**：没有审批通道 → 拒绝；超时 → 拒绝；通道异常 → 拒绝。
`--approve` 是显式逃生门，并记录 `by: cli-auto`。

**Consequences**：

- CI 里 `ask` 会失败而不是静默执行（更安全，但需要配置 `approval=off` 或 `--approve`）；
- 用户必须理解"没有弹窗 = 拒绝"；
- 审计能回答"谁批准的"。

---

## ADR-4：零运行时依赖 + 单包

**Context**：目标用户是 Windows 开发者/部署机器。依赖越多，安装越脆（原生模块、编译工具链、
代理与镜像）。大型 agent 框架常用数百个包换"处处可替换"，但那是框架级目标，不是本项目的目标。

**Decision**：运行时零依赖；只把 TypeScript 作为 devDependency；单包 + 分层目录。

**Consequences**：

- 安装 = 一次 npm 下载，没有原生编译；
- 自己实现 glob、SSE、Markdown、调度、索引（每个都保持小而可测）；
- 插件 API 需要自己设计（没有 Cordis 的 DI/HMR）；
- 包体 ~270KB（tgz）。

---

## ADR-5：JSONL 而不是 SQLite（当前阶段）

**Context**：需要持久化事件、可恢复、可审计、可 grep。SQLite 有事务与索引，但增加依赖
（原生模块或 wasm），且事件是追加型、按会话读取的。

**Decision**：每会话一个 `session.v1.jsonl`，header 带格式版本；一条事件 fsync 一次；
崩溃只容忍最后一行残缺。

**Consequences**：

- 直接用记事本/grep 就能排障；
- 会话列表是线性扫描，几千个会话后变慢；
- 没有跨会话 SQL 查询（记忆用单独倒排索引）；
- 格式演进要写新文件（`session.v2.jsonl`），不原地迁移。

**何时会改**：会话数上万、或需要全文检索/多进程并发时，引入 SQLite 作为索引，事件文件仍是真相。

---

## ADR-6：只做 OpenAI 兼容适配器

**Context**：DeepSeek/OpenAI/OpenRouter/Ollama/vLLM/LM Studio 都支持 Chat Completions。
写 N 个原生适配器是维护负担，收益只有少数厂商特有能力。

**Decision**：一个适配器 + provider 预设表；`baseUrl` 可覆盖；支持流式、工具调用、重试、超时。
不支持的厂商特性（如某些 reasoning 字段）明确不承诺；DeepSeek 思考模式携带 tools 时，
历史 `reasoning_content` 会按 API 要求回传，以保持上下文连续和前缀缓存稳定。

**Consequences**：

- "支持多模型"= 改两行配置；
- 无法利用 Anthropic 的 prompt caching / 原生 thinking 等特性；
- 不同厂商的细微差异（usage 缺失、tool_call id）要在适配器里兼容。

---

## ADR-7：token 用启发式估算

**Context**：压缩需要预算判断；引入 tokenizer（tiktoken 等）会带来依赖与模型差异。

**Decision**：ASCII ≈ 4 字符/token，CJK ≈ 1 字符/token（保守高估）；真实 usage 以模型返回为准，
缺失时标注 `≈`。

**Consequences**：

- 压缩触发可能偏早（更安全，少花 token）；
- 不能用于精确计费；
- 换 tokenizer 是可插拔的后续工作。

---

## ADR-8：循环薄，策略在流水线

**Context**：如果循环里写 `if (tool === 'run_cmd' && dangerous)`，每加一个工具/规则都要改循环。

**Decision**：循环只负责"步进 + 调模型 + 执行工具组"；校验、沙箱、命令规则、审批、超时、落盘
全在 `ToolPipeline` 的 pre/post 钩子里。

**Consequences**：

- 插件能加策略而不改内核；
- 流水线顺序成为契约，必须有测试；
- 调试时需要理解 waterfall 的 `next()` 语义。

---

## ADR-9：Web 用"推事件 + 拉投影"

**Context**：客户端可以自己 fold 事件，也可以让服务端给视图。两套 fold 必然漂移。

**Decision**：SSE 只推"有新事件/token/审批"；渲染数据永远来自 `/api/sessions/:id` 投影。
投影是纯函数，与 CLI `project` 共用。

**Consequences**：

- 客户端简单、不会与服务端逻辑分叉；
- 每次事件触发一次全量 state 拉取（当前规模可接受）；
- 长会话的全量渲染会成为瓶颈（路线图：增量投影）。

---

## ADR-10：不引入前端框架

**Context**：Web UI 是产品门面，但构建链会带来 node_modules、打包、热更新、版本漂移。

**Decision**：原生 ESM + 手写 CSS + 自建 Markdown 渲染；服务端直接托管静态文件。

**Consequences**：

- 零构建、直接改直接看；
- 复杂交互要自己写（但当前需求可控）；
- 必须自己做 XSS 防护（不用 innerHTML，链接白名单）。

---

## ADR-11：workflow 用 `node:vm`，并明确它不是沙箱

**Context**：模型需要写一段脚本扇出子代理。独立进程 + 权限收紧成本高；`node:vm` 简单但有逃逸风险。

**Decision**：只在本地可信场景使用，限制脚本长度/执行时间/并发数，文档明确标注"不是安全边界"。

**Consequences**：

- 灵活、零依赖；
- 不能把 workflow 暴露给不可信输入；
- 异步 Promise 的超时控制不完整。

---

## ADR-12：Windows 优先的安装与路径处理

**Context**：目标用户大量在 Windows；PowerShell 版本、junction、路径分隔符、文件锁都是真实坑。

**Decision**：

- 安装器用 PowerShell（无需管理员，写用户 PATH）；
- 沙箱用 `realpathSync.native` 解析 junction；
- 会话锁用 pid + host 检测；
- 命令执行优先 `pwsh`，回退 `powershell.exe`；
- 文档默认给 PowerShell 示例。

**Consequences**：

- Windows 体验是一等公民；
- 部分实现（锁、路径）比其他平台更复杂；
- 仍需在 CI 上同时跑 Ubuntu，避免平台假设。

---

## 如果重来，会改什么

1. **更早引入 SQLite 索引**：会话列表与检索在真实使用中先到瓶颈。
2. **事件 schema 用版本化 codegen**：现在靠手写类型 + 测试，规模大了容易漏。
3. **审批做成全局 broker + 通知中心**：目前按会话广播，跨会话会错过。
4. **token 计量接 provider usage**：流式场景下精确计量比估算更有用。
5. **前端用增量投影**：长会话全量重渲染是明显浪费。
