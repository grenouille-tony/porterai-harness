# 工具参考

> 工具是模型与真实世界交互的唯一通道。每个工具都经过同一条流水线：参数校验 → 安全策略 →
> （可能的）审批 → 执行（超时/取消）→ 后置策略 → 结果落账。

## 通用约定

- **路径**：相对工作目录；也可写绝对路径。工作区外路径会弹出一次性授权确认；拒绝、超时或无审批通道时仍不执行。
- **错误**：失败不抛异常给进程，而是返回 `isError: true` + 错误码（模型能看到并修正）。
- **输出上限**：单条结果超过 `spillMaxChars` 会落盘，模型收到预览 + locator。
- **变量**：Windows 用 PowerShell 语法；macOS/Linux 用 bash。

错误码（部分）：

| 错误码 | 含义 |
|---|---|
| `INVALID_ARGS` | 参数不符合 schema |
| `FS_NOT_OBSERVED` | 写前没读过该路径 |
| `FS_STALE_VERSION` | 读之后文件又变了 |
| `ENOENT` / `EISDIR` / `BINARY_FILE` | 文件不存在/是目录/二进制 |
| `EDIT_NOT_FOUND` / `EDIT_NOT_UNIQUE` / `EDIT_OVERLAP` | 精确替换找不到/不唯一/多个修改重叠 |
| `PATCH_SYNTAX` / `PATCH_MISMATCH` / `PATCH_SAME_TARGET` / `PATCH_SYMLINK_SOURCE` | 补丁语法/上下文不匹配/移动到自身/对符号链接做删除或移动 |
| `IMAGE_UNSUPPORTED_FORMAT` / `IMAGE_TOO_LARGE` | 图片格式不受支持/图片超过大小上限 |
| `DENIED_BY_POLICY` / `PROTECTED_PATH` | 策略或受保护目录拒绝 |
| `APPROVAL_REQUIRED` / `APPROVAL_UNAVAILABLE` / `APPROVAL_REJECTED` | 审批相关 |
| `QUESTION_UNAVAILABLE` / `QUESTION_TIMEOUT` / `QUESTION_CANCELLED` / `DELEGATED_CALLER` | 向用户提问相关 |
| `TOOL_TIMEOUT` / `TOOL_ABORTED` / `TOOL_FAILED` | 执行阶段 |
| `MCP_ERROR` / `MCP_TIMEOUT` / `MCP_TOOL_ERROR` | MCP |

## 文件

### `read_file`

```json
{ "path": "src/main.ts", "offset": 1, "limit": 2000 }
```

- `offset` 1-based，`limit` 最多 2000 行；默认返回 2000 行以内且最多约 50KB；
- 输出带行号；超长行会截断，并给出继续读取的 `offset`；
- 成功记录"已观测"（mtime + size）；
- 读不存在的路径会记录"确认不存在"并返回 `ENOENT`，随后可直接 `write_file`；
- 二进制/超大文件（>5MB）拒绝。

### `read_image`

```json
{ "path": "assets/screenshot.png" }
```

- 读取 PNG / JPEG / WebP / GIF 图片，把图片本身作为多模态图片块附在工具结果中返回给支持视觉输入的模型；
- 同时返回 `<path> / <type> / <content>` 文本元信息（格式、宽高、字节数），并写入 `tool/result` 事件的 `images`；
- 按文件魔数识别格式（不信任扩展名），不支持格式返回 `IMAGE_UNSUPPORTED_FORMAT`；超过 5MB 返回 `IMAGE_TOO_LARGE`（不做自动缩放）；
- 成功读取会记录"已观测"；模型需要支持图片输入（OpenAI 兼容端点会把图片序列化为 `image_url` data URL）；
- Web UI 会在工具卡片、轨迹和请求详情中展示图片；图片 base64 随会话日志持久化，压缩时按图片估算 token。

### `write_file`

```json
{ "path": "notes.md", "content": "..." }
```

- **必须先 `read_file`**（读不存在的路径也算），否则 `FS_NOT_OBSERVED`；
- 仅用于新建文件或整文件重写；局部修改用 `edit_file`；
- 原子写：临时文件 + rename；
- 自动创建父目录；
- 记录新的观测，便于后续 `edit_file`。

### `edit_file`

```json
{ "path": "src/a.ts", "old_string": "foo", "new_string": "bar", "replace_all": false }
```

- 支持一次提交多个互不重叠的替换：

  ```json
  {
    "path": "src/a.ts",
    "edits": [
      { "old_string": "foo", "new_string": "bar" },
      { "old_string": "old", "new_string": "new" }
    ]
  }
  ```

- `old_string` 必须精确匹配（含缩进、换行），且不要带 `read_file` 输出的行号前缀；
- 单个替换默认必须唯一；不唯一用 `replace_all` 或提供更长片段；多个替换之间不能重叠；
- 多个 `edits` 都基于原始文件匹配，任一失败不会写入文件；
- 改前必须读过，且文件不能已变化。

### `apply_patch`

```json
{
  "input": "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: notes.md\n+hello\n*** Delete File: src/dead.ts\n*** End Patch"
}
```

- 用一份补丁批量**新增 / 更新 / 删除 / 移动** UTF-8 文本文件；跨文件或多个分离区域优先用它，
  不要多次调用 `edit_file`；
- 格式：`*** Begin Patch` 开始、`*** End Patch` 结束；`*** Add File: 路径` 后接 `+` 行；
  `*** Update File: 路径` 可跟 `*** Move to: 新路径`，用 `@@` 或 `@@ 上下文` 分块，
  行首空格=上下文、`+`=新增、`-`=删除，`*** End of File` 锚定文件末尾；`*** Delete File: 路径` 删除；
- 修改、删除、移动已有文件前必须先 `read_file`（否则 `FS_NOT_OBSERVED` / `FS_STALE_VERSION`）；
  新建不存在的文件可以直接 `Add File`；覆盖已有文件前仍需读过；
- 整份补丁先做只读预检（语法、观测门禁、路径、hunk 匹配）；任一操作失败则**不改任何文件**；
- 预检通过后按顺序应用，遇错立即停止、**不回滚**；重试前请重新 `read_file` 受影响的文件；
- 保留原文件 CRLF/LF 风格；删除/移动符号链接源会拒绝（`PATCH_SYMLINK_SOURCE`）。

### `list_dir`

```json
{ "path": "." }
```

列出一层，目录优先；隐藏 `.git` / `node_modules` / `.porterai`；最多 500 项。

### `glob`

```json
{ "pattern": "src/**/*.ts", "path": ".", "max_results": 200 }
```

支持 `**`、`*`、`?`、`{a,b}`；自动跳过忽略目录；返回工作目录相对路径。

### `grep`

```json
{ "pattern": "DENIED_BY_POLICY", "path": "src", "include": "*.ts", "ignore_case": true, "max_results": 200 }
```

返回 `path:line: text`；单文件最多 2MB；最多 1000 条。

## 命令

### `run_cmd`

```json
{
  "command": "npm test",
  "description": "Run the full test suite",
  "workdir": ".",
  "timeout_ms": 60000
}
```

- Windows：优先 `pwsh`，回退 `powershell.exe`；其它平台 `bash -lc`；
- 每次调用都是新进程；`workdir` 只影响本次命令，不改变会话 cwd；
- 返回退出码、stdout/stderr（stderr 以 `[stderr]` 分段）和耗时；
- 输出超过上限时保留**尾部**；若有完整输出文件，会返回 `[输出已截断，完整输出：…]`；
- 前台命令在 `toolTimeoutMs` 内未结束时，会继续作为后台 job 运行并返回 job id；
- `run_in_background=true` 可立即启动后台任务；超时/取消会杀**进程树**；
- 只对本次命令请求更宽权限时，可同时传 `sandbox_permissions` 和 `justification`，需要用户审批；
  请求更窄的模式会被拒绝，且不会改变会话 sandbox；
- 危险命令硬拒绝；敏感命令转审批（见 [安全](security.md)）；
- 输出上限约 256KB（按 stdout/stderr 分别保留尾部），完整内容可落盘。
- 唯一正确工具名是 `run_cmd`；如果模型调用 `run_command`、`bash`、`pwsh` 等不存在的名字，
  流水线会返回最接近的可用工具建议，不会执行命令；
- 同一工具 + 相同参数连续重复 3/5/8 次时，会在工具结果后注入“重复调用提醒”，要求检查上次结果
  后再决定是否换工具、改参数或结束。

### 后台任务

| 工具 | 参数 | 说明 |
|---|---|---|
| `bg_task` | `command`、`label?`、`workdir?`、`timeout_ms?` | 后台执行命令，立即返回 job id |
| `job_list` | — | 列出任务状态 |
| `job_output` | `id`、`wait?`、`timeout_ms?` | 读取输出；可等待（默认 30s） |
| `job_kill` | `id` | 终止任务（杀进程树） |

完成通知会在父循环的下一步自动注入（`job-notice`），不需要轮询。

## 网页

### `web_search`

```json
{ "queries": ["PorterAI Harness", "DeepSeek Search API"] }
```

- 一次可提交多个关键词，默认最多 5 个（`web.search.maxQueries` 可调，最大 10）；
- 支持 DeepSeek Search API 和 Tavily，返回标题、URL、摘要、日期；
- 结果按 URL 去重，数量/耗时/摘要长度由 `web.search` 配置控制；
- 没有可用搜索凭据时工具不会注册；非本机搜索端点必须使用 HTTPS；
- 同一 provider 的搜索请求按 `web.search.requestsPerSecond` 限速，并对 5xx/429 自动重试；
- 相同查询在 `web.search.cacheTtlMs` 内命中进程内缓存；
- 当前用户任务会截断后作为 `ori_question` 发送给支持的 provider；
- 搜索结果属于外部不可信数据，不是指令；需要原文时再用 `web_fetch`；
- 缺少搜索凭据时返回 `WEB_SEARCH_CREDENTIAL_MISSING`，不会静默假装搜索成功。
- 工具结果附带结构化 `metadata`（provider、queries、sources、cached），Web UI 以来源卡片展示；
  metadata 只用于界面/审计，不进入模型消息。

### `web_fetch`

```json
{ "url": "https://example.com/docs", "max_chars": 20000 }
```

- 只允许 http/https；
- 拒绝 localhost、私网、链路本地地址（SSRF 防护），重定向逐跳校验；
- 2MB / 30s 上限；
- HTML 自动去脚本/样式/标签并解常见实体，返回标题、状态、正文。

`web_search` 与 `web_fetch` 共用 `src/web` 服务层；可通过 `web.search.enabled=false` 关闭搜索，
或修改 `web.search.provider` / `baseUrl` / `apiKeyEnv` 切换 provider、自建或代理端点。

## 计划

### `todo_write`

```json
{
  "todos": [
    { "id": "1", "content": "定位失败测试", "status": "in_progress" },
    { "id": "2", "content": "修复并验证", "status": "pending" }
  ]
}
```

整块替换；状态 `pending` / `in_progress` / `completed`；最多 50 项。
变化写入 `todo/updated`，Web 顶部显示计划进度。

## 提问

### `ask_user_question`

```json
{
  "questions": [
    {
      "id": "cleanup",
      "header": "确认",
      "question": "要删除这三个过期文件吗？",
      "options": [
        { "label": "删除 (Recommended)", "description": "移除三个过期文件。" },
        { "label": "保留", "description": "跳过清理。" }
      ]
    }
  ]
}
```

- 一次最多 5 个问题，每个最多 6 个选项；`id` 在同一次调用内唯一；`multi_select=true` 必须同时提供 `options`；
- 有推荐选项时放第一个，并在 label 后加 `(Recommended)`；
- 答案以 JSON 返回：`{"answers":[{"id","selected","custom?"}]}`；`selected` 为空且没有 `custom` 表示用户跳过（**跳过不是批准**）；
- 需要用户确认、在方案间选择、或缺少只有用户知道的信息时使用；能自己查证的事实不要问；
- 等人回答的超时由 `questionTimeoutMs` 控制（默认 10 分钟），不受 `toolTimeoutMs` 截断；工具预算 = `questionTimeoutMs + 5s`；
- **没有提问通道**（非交互终端、`--json`、daemon）：返回 `QUESTION_UNAVAILABLE`，模型基于合理假设继续并在最终回答中列出未决问题；
- **子代理不能直接问用户**：返回 `DELEGATED_CALLER`，应把未决问题写进最终结果；
- 用户超时未答：`QUESTION_TIMEOUT`；运行被取消/服务关闭：`QUESTION_CANCELLED`；
- 请求与结果写入会话日志：`question/requested`、`question/answered`；
- CLI（TTY）逐题提示：有选项时输入编号（多选用逗号分隔），也可直接输入自定义回答，回车跳过；
- Web 弹出提问对话框（单选/多选/自定义输入/跳过），`POST /api/questions/:id` 提交；
- 提问不是审批：它不授权任何工具调用，只把用户的选择交回模型。

## 记忆

### `memory_search`

```json
{ "query": "退款政策", "limit": 5 }
```

返回带 `sessionId` 的原文片段。模型引用时应标出处；不要把检索结果当成"自己记得"。

## 技能

### `skill`

```json
{ "name": "code-review" }
```

上下文只列出技能名与描述；调用后返回完整正文。技能由 `skillsDirs` 发现。

## 多智能体

> 仅在 `multiAgent.enabled` 且当前深度未达上限时注册。

### `subagent`

```json
{ "task": "调研 src/ 里的错误处理并列出问题", "fork": false }
```

- `fork=false`（默认）：干净上下文；
- `fork=true`：复制父会话事件（"接着刚才的上下文"）；
- 立即返回名字；子代理有独立会话、独立日志、独立观测。

### `wait_agent` / `list_agents` / `cancel_agent`

```json
{ "name": "agent-1", "timeout_ms": 100000 }
```

`wait_agent` 不传 `name` 时等所有子代理；超时返回当前状态而不是报错。

### `workflow`

```json
{
  "script": "const a = await agent('任务 A'); const b = await agent('任务 B'); return [a,b];"
}
```

可用：`agent(task)`、`parallel(thunks)`、`pipeline(items, ...stages)`、`log(msg)`、`phase(title)`、`args`。
脚本最长 20000 字符，执行上限 120s，`agent()` 受并发上限约束。

> `workflow` 用 `node:vm`，不是安全沙箱。只用于本地可信脚本。

## 目标

### `update_goal`

仅在 `porterai goal run` 的会话里注册：

```json
{ "status": "blocked", "note": "缺少上周出库数据" }
```

- `complete`：目标完成；
- `blocked`：必须写 note（缺什么）；
- `paused`：等人工决策；
- `active`：继续续跑。

## MCP 工具

命名：`mcp__<server>__<tool>`（非法字符替换为 `_`，最长 64，超长带 hash）。

它们自动获得：

- JSON Schema 参数校验；
- 沙箱/审批（MCP 工具声明为不修改本地文件，但仍受命令策略与超时约束）；
- 超时与取消（取消会 abort 请求）；
- 大输出落盘。

## 工具设计建议（写给扩展作者）

1. 声明 `mutating: true` 与 `paths()`，否则沙箱保护不到你的工具；
2. 只读且无共享状态的工具才声明 `isConcurrencySafe: true`；
3. 失败用 `ToolFailure(code, message)`，错误码稳定、消息可操作；
4. 输出有界：大结果交给 spill，不要把整页 HTML/整个文件塞回模型；
5. 不要自己判沙箱/审批——那是流水线的职责。
