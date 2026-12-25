# Web UI 与 HTTP API

## 启动

```powershell
porterai serve
# Web UI: http://127.0.0.1:5678
```

```powershell
porterai serve --port 6000
porterai serve --host 0.0.0.0 --token "long-random-token"
```

- 默认只监听 `127.0.0.1`；
- 非回环 host 必须提供 token；
- 带 token 的启动会打印 `http://127.0.0.1:5678/?token=...`；
- 页面会把 token 存到 `sessionStorage` 并从地址栏移除。

## UI 能力

- 会话列表（按创建时间倒序；子代理默认隐藏）
- 新建会话、切换会话、深链 `?session=<id>`
- 消息流（安全 Markdown 渲染）
- 工具卡片：名称/耗时/参数/结果，失败标红，可折叠
- 计划进度（来自 `todo/updated`）
- 本轮改动卡片（来自 `workspace/changes`；点击文件查看本轮开始与结束的 diff）
- 流式 token 输出（瞬态，不落日志）
- 停止当前轮次
- 审批弹窗（批准/拒绝，决定写入日志）
- 能力面板（工具/技能/插件/MCP/参数）
- 深色 / 浅色主题（右上角切换；选择保存在 localStorage）
- 模型思考过程（`reasoning_content`，模型支持时；流式显示并保留在会话事件里）
- 重复工具调用提醒（同一工具/参数连续重复时以 `repeat-tool-reminder` 用户消息注入）
- 「对话 / 轨迹」页签：只读轨迹展示系统提示词快照、工具定义、上下文注入/替换、思考、工具调用和压缩；
  默认不重复完整提示词，系统/工具变化时显示更新记录与差异；轨迹默认只加载最新一页（50 条），
  顶部「加载更早的历史」或滚动到顶部时按需向前加载（历史提示词差异会自动补载）
- 每一步「查看本次完整输入」：按 request 边界重放当时的 system/messages，并可查看由同一序列化函数
  生成的 OpenAI HTTP 请求体（不含 API key）
- 运行设置面板（编辑 API key、工作区、provider/模型/端点、沙箱、审批；保存后重建并刷新）
- 运行状态与 token 用量

## 鉴权

设置了 token 时，所有 `/api/*` 需要：

```http
Authorization: Bearer <token>
```

或（EventSource 不能设 header）：

```text
/api/sessions/:id/stream?token=<token>
```

静态资源（`/`、`/assets/*`）不需要 token——它们不含数据。

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | Web UI |
| GET | `/assets/*` | 静态资源（白名单） |
| GET | `/api/health` | 健康检查 |
| GET | `/api/config` | 生效配置（脱敏，包含 apiKeySet/apiKeyMasked、web.search、webSearchReady） |
| GET | `/api/file?path=...` | 只读预览工作区内文本文件；受当前沙箱路径检查约束 |
| POST | `/api/settings` | 保存并应用模型/端点/API key/工作区/权限/Web 搜索（运行中拒绝） |
| GET | `/api/capabilities` | 工具/技能/插件/MCP |
| GET | `/api/sessions?all=1` | 会话列表（`all=1` 含子代理） |
| POST | `/api/sessions` | 新建会话 |
| GET | `/api/sessions/:id` | 投影视图（渲染唯一数据源） |
| GET | `/api/sessions/:id/trajectory` | 只读轨迹（默认最新 50 条；`limit`/`before`/`from` 分页，见下） |
| GET | `/api/sessions/:id/requests/:requestId` | 单次模型请求的完整输入、工具/配置与 wire body 预览 |
| GET | `/api/sessions/:id/changes/:turn/:index` | 本轮某个文件的 turn 开始/结束 diff（Host 内存中保留；重启后不可用） |
| GET | `/api/sessions/:id/events?limit=500` | 最近事件（脱敏） |
| GET | `/api/sessions/:id/stream` | SSE |
| POST | `/api/sessions/:id/messages` | `{ "text": "...", "images"?: [...] }` → 202 |
| POST | `/api/sessions/:id/cancel` | 取消当前轮 |
| POST | `/api/sessions/:id/close` | 关闭运行时、释放文件锁 |
| POST | `/api/sessions/:id/rename` | `{ "title": "..." }` 重命名会话（空字符串恢复自动标题） |
| GET | `/api/approvals` | 待审批列表 |
| POST | `/api/approvals/:id` | `{ "approved": true }` |
| GET | `/api/questions` | 待回答的提问列表（`ask_user_question`） |
| POST | `/api/questions/:id` | `{ "answers": [{ "id", "selected": [], "custom"? }] }` |

聊天消息可以附带图片（`text` 与 `images` 至少一项非空）：

```json
{
  "text": "看看这张截图",
  "images": [
    { "mediaType": "image/png", "dataBase64": "iVBORw0KGgo...", "name": "screenshot.png" }
  ]
}
```

- 一次最多 4 张，每张最多 5MB；仅支持 PNG/JPEG/WebP/GIF，服务端按魔数校验内容与 `mediaType` 一致；
- 图片随用户消息写入 `user/message.images`，OpenAI 兼容适配器序列化为 `image_url` data URL；
- Web 聊天输入框支持直接粘贴图片，发送前显示预览并可在输入框中移除。

轨迹分页（`GET /api/sessions/:id/trajectory`）：

- 无参数：返回最新 50 条，响应 `{ items, hasMore, nextBefore? }`；
- `?limit=N`：返回窗口中最新的 N 条（最多 500）；
- `?before=<seq>&limit=N`：返回 `seq` 之前的更早历史（Web UI 向前加载）；
- `?from=<seq>`：返回 `seq` 及之后的已加载区间（Web UI 刷新，默认不截断）；
- `hasMore` 表示返回条目之前还有更早的轨迹记录，`nextBefore` 是下一页的 `before` 游标。

## 示例

### 健康检查

```powershell
Invoke-RestMethod http://127.0.0.1:5678/api/health
```

```json
{ "ok": true, "version": "0.1.0", "uptimeMs": 5321, "sessions": 0, "activeRuns": 0, "pendingApprovals": 0, "host": "127.0.0.1", "port": 5678 }
```

### 保存运行设置

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:5678/api/settings `
  -ContentType application/json -Body '{
    "provider":"deepseek",
    "model":"deepseek-chat",
    "baseUrl":"https://api.deepseek.com",
    "workspace":"D:\\my-project",
    "sandbox":"workspace-write",
    "approval":"auto",
    "maxSteps":200,
    "webSearch":{
      "enabled":true,
      "provider":"tavily",
      "baseUrl":"https://api.tavily.com",
      "apiKeyEnv":"TAVILY_API_KEY",
      "count":8,
      "maxQueries":5,
      "requestsPerSecond":5
    },
    "apiKey":"sk-..."
  }'
```

运行中的会话存在时返回 409；成功后服务会用新配置重建并关闭旧的 SSE 连接，前端应刷新页面。
`maxSteps` 可省略（保持当前值）；必须是正整数。修改后会写入项目配置。
`apiKey` 可省略（保持现有凭据）；永远不会从 `/api/config` 返回完整值。
`webSearch` 可省略（保持现有搜索配置）；修改后会写入项目配置，未提供凭据时 `webSearchReady=false`
且不注册 `web_search`。

### 新建会话并运行

```powershell
$s = Invoke-RestMethod -Method Post http://127.0.0.1:5678/api/sessions -ContentType application/json -Body '{}'
Invoke-RestMethod -Method Post "http://127.0.0.1:5678/api/sessions/$($s.id)/messages" `
  -ContentType application/json -Body '{"text":"总结这个项目"}' -StatusCodeVariable code
$code    # 202
Invoke-RestMethod "http://127.0.0.1:5678/api/sessions/$($s.id)"
```

### 投影响应

```json
{
  "session": { "id": "s-...", "title": "...", "cwd": "D:\\proj", "createdAt": 0, "updatedAt": 0, "model": "deepseek-chat" },
  "items": [
    { "kind": "message", "seq": 2, "role": "user", "text": "...", "at": 0 },
    { "kind": "tool", "seq": 5, "callId": "c1", "name": "read_file", "args": "{\"path\":\"README.md\"}", "result": "...", "isError": false, "durationMs": 4, "at": 0 },
    { "kind": "notice", "seq": 7, "source": "job-notice", "text": "...", "at": 0 },
    { "kind": "compaction", "seq": 9, "shadowed": 12, "summary": "...", "at": 0 }
  ],
  "status": { "state": "ended", "turn": 1, "step": 3, "endedWith": "completed" },
  "counts": { "events": 20, "nodes": 12, "messages": 12, "compactions": 0, "toolCalls": 2, "toolErrors": 0 },
  "usage": { "input": 6800, "output": 141, "estimated": false },
  "todos": [{ "id": "1", "content": "...", "status": "completed" }]
}
```

`status.state`：`idle` / `running` / `ended`。
`endedWith`：`completed` / `max-steps` / `error` / `aborted` / `interrupted`。

## SSE

```text
GET /api/sessions/:id/stream
Content-Type: text/event-stream
```

| event | data | 说明 |
|---|---|---|
| `status` | `{state, turn?, step?, endedWith?, usage?, answer?}` | 运行状态变化 |
| `session-event` | `{seq, type, at}` | 有新持久事件；客户端应重新拉投影 |
| `delta` | `{delta}` | 瞬态 token 增量（不落日志） |
| `reasoning` | `{delta}` | 瞬态思考内容增量（模型支持 `reasoning_content` 时；不落日志，结束时存入 `assistant/message.reasoning`） |
| `stream-reset` | `{}` | 流式响应中途失败并准备重试；客户端应清空当前瞬态输出 |
| `tool` | `{phase, callId, name, isError?, durationMs?}` | 工具开始/结束（用于即时反馈） |
| `compaction` | `{shadowed, before, after}` | 发生压缩 |
| `approval` | `{id, sessionId, tool, reason, argsPreview, ...}` | 需要审批 |
| `approval-settled` | `{approvalId, approved, by}` | 审批已结算 |
| `question` | `{id, sessionId, questions: [{id, question, header?, options?, multiSelect?}]}` | 模型向用户提问 |
| `question-settled` | `{questionId, outcome, by}` | 提问已结算（answered/timeout/cancelled/...） |
| `error` | `{message}` | 运行错误 |
| `: ping` | — | 20s 保活注释 |

设计原则：**推事件、拉投影**。客户端收到任何 `session-event` 后重新请求
`GET /api/sessions/:id`，避免在客户端复制折叠逻辑。

## 审批流程

```text
工具需要 ask
  → 服务端广播 approval 事件
  → 浏览器弹窗
  → POST /api/approvals/:id {approved}
  → 工具继续/拒绝
  → 写 approval/requested 与 approval/decided 事件
  → 广播 approval-settled
```

- 没有页面在线 → 等待超时（默认 5 分钟）→ 拒绝；
- 批准只对这一次调用有效；
- 每个会话同时只跑一轮（重复提交返回 409）；
- 全局同时最多 4 个会话轮次（超出返回 429）。

## 提问流程

```text
模型调用 ask_user_question
  → 服务端广播 question 事件
  → 浏览器弹提问框（选项单选/多选 + 自定义输入，可跳过）
  → POST /api/questions/:id {answers}
  → 回答作为工具结果返回模型
  → 写 question/requested 与 question/answered 事件
  → 广播 question-settled
```

- 超时由 `questionTimeoutMs`（默认 10 分钟）控制；超时/取消后等待中的提问从列表移除；
- 页面刷新后可从 `GET /api/questions` 重新获取待回答问题；
- 跳过（`selected: []` 且无 `custom`）不是批准。

## 安全头

静态页面返回：

```text
Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline';
  script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cache-Control: no-store（API）
```

## 限制

- 单进程、单用户；没有多租户鉴权；
- 没有 WebSocket（SSE 足够且更简单）；
- 没有 CORS 配置（同源使用；需要跨域时用反向代理）；
- 空闲 15 分钟释放会话锁；释放后 SSE 仍可重连并重新打开；
- `GET /events` 返回最近 500 条（最多 5000），完整历史在 `.porterai/sessions/`。

## 嵌入到自己的系统

```js
// 任何语言都可以：这就是 HTTP + SSE
const res = await fetch('http://127.0.0.1:5678/api/sessions', { method: 'POST' })
const { id } = await res.json()
await fetch(`http://127.0.0.1:5678/api/sessions/${id}/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: '检查依赖并给出升级建议' }),
})
// 然后轮询 GET /api/sessions/:id 或订阅 SSE
```
