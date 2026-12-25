# 配置

## 优先级

```text
默认值
  < ~/.porterai/config.json        用户级默认
  < <project>/porterai.config.json 项目级
  < 环境变量
  < CLI 参数
```

`porterai config` 会打印实际生效值、合并顺序与告警。未知字段不会让程序崩溃，但拼错的
**已知字段类型**会被修正并告警（例如 `sandbox: "oops"` 回退为 `read-only`）。

## 环境文件（.env）

PorterAI 读取**工作区**的环境文件，而不是启动命令所在目录的：

```text
<workspace>/.env
~/.porterai/.env
```

用 `--cwd D:\my-project` 时，工作区是 `D:\my-project`。API key 也可以在 Web UI 的
「运行设置」里保存，写入 `~/.porterai/credentials.json`；环境变量（包括 `.env` 加载的）
优先级更高。

> 用 `npm start` / `porterai start` 启动时，没有 `--cwd` 会使用上次在 Web 设置里保存的工作区。

## 最小配置

```json
{
  "provider": "deepseek",
  "model": "deepseek-chat",
  "sandbox": "workspace-write",
  "approval": "auto"
}
```

`porterai init` 会生成一份带注释的推荐配置（严格 JSON，不支持注释）。

## 字段

### 模型

| 字段 | 默认 | 说明 |
|---|---|---|
| `provider` | `deepseek` | `deepseek` / `openai` / `openrouter` / `ollama` / `lmstudio` / `vllm` / `custom` / `mock` |
| `model` | `deepseek-chat` | 模型名 |
| `baseUrl` | `https://api.deepseek.com` | OpenAI 兼容端点（不要带尾斜杠） |
| `apiKeyEnv` | `DEEPSEEK_API_KEY` | 从哪个环境变量取 key |
| `apiKey` | 空 | 不建议写在项目配置里；用 `porterai auth set` |
| `headers` | `{}` | 额外请求头（网关需要时） |
| `temperature` | `0.2` | 采样温度 |
| `maxOutputTokens` | 未设置 | 传给 `max_tokens` |
| `requestTimeoutMs` | `180000` | 单次模型请求超时 |
| `retries` | `2` | 429/5xx/网络错误重试次数（指数退避，尊重 Retry-After）；流式中途断开时 Web 会清空部分输出后重试，CLI 不带部分输出重试 |
| `streaming` | `true` | 流式输出（瞬态，不落日志） |
| `toolOrder` | 未设置 | 模型可见 tools schema 顺序；未设置时按名称字典序，设置时必须包含 `<unlisted-tools>` |

### 工具顺序

发给模型的 `tools` 数组会先按名称的代码单元字典序规范化，保证插件、MCP、内置工具
的注册顺序变化不会让请求前缀变化。如果要固定一个面向任务的顺序，配置：

```json
{
  "toolOrder": ["read_file", "write_file", "edit_file", "<unlisted-tools>", "workflow"]
}
```

- 列出的工具按配置顺序排；
- 未列出的工具插到 `<unlisted-tools>` 位置，并按名称排序；
- 重复项、缺少 `<unlisted-tools>`、列出未注册工具都会报错；
- 列出的名称必须属于当前部署可能注册的工具；只存在部分会话的工具可以不出现（例如子代理会话没有多智能体工具）。

### 安全与预算

| 字段 | 默认 | 说明 |
|---|---|---|
| `sandbox` | `workspace-write` | `read-only` / `workspace-write` / `danger-full-access` |
| `approval` | `auto` | `auto`：按策略问；`strict`：所有变更类调用都问；`off`：所有 ask 直接拒绝 |
| `approvalTimeoutMs` | `300000` | 审批超时（超时视为拒绝） |
| `questionTimeoutMs` | `600000` | `ask_user_question` 等用户回答的超时（工具预算 = 此值 + 5s；超时返回 `QUESTION_TIMEOUT`） |
| `maxSteps` | `200` | 单轮最大步数；最后一步进入收尾（不执行工具调用，但保留 tools 声明以稳定前缀缓存）；可在 Web「运行设置」或配置中修改 |
| `maxParallelToolCalls` | `4` | 单个并行组上限 |
| `toolTimeoutMs` | `120000` | 单次工具执行超时 |
| `spillMaxChars` | `12000` | 超过多少字符的结果落盘 |
| `sessionFsync` | `true` | 每条事件落盘后 fsync |
| `ignore` | 见下 | 遍历/搜索时忽略的 glob |

默认 `ignore`：

```json
["**/node_modules/**", "**/.git/**", "**/.porterai/**", "**/dist/**"]
```

### 压缩

```json
{
  "compaction": {
    "enabled": true,
    "maxContextTokens": 60000,
    "contextWindowTokens": 1048576,
    "keepTail": 8,
    "reserveTokens": 8000,
    "pruneToolResults": true,
    "toolResultPruneThresholdChars": 8192,
    "toolResultPruneHeadChars": 4096,
    "toolResultPruneTailChars": 1024
  }
}
```

生效窗口：优先使用 `contextWindowTokens`；没有显式设置时，`deepseek-flash` / `deepseek-v4-pro`
使用已知的 1,048,576 token 窗口；其他模型回退到 `maxContextTokens`（默认 60,000）。
`maxContextTokens` 保留为兼容/未知模型兜底。

触发：估算 token > 生效窗口 - `reserveTokens`。
触发压缩后先把超过 `toolResultPruneThresholdChars` 的工具结果裁剪为
`toolResultPruneHeadChars` + 标记 + `toolResultPruneTailChars`，再用重新计算后的上下文决定是否需要摘要；
原始工具结果仍保留在 session log 中。
`keepTail` 按 surface 消息节点数保留。系统提示词永不压；`runtime-context` /
`instructions-context` / `skills-context` 被压缩遮蔽时会在下一次请求前重新注入。

### 多智能体

```json
{ "multiAgent": { "enabled": true, "maxConcurrent": 4, "maxDepth": 2 } }
```

- `maxConcurrent`：同时运行的子代理数；
- `maxDepth`：根为 0，达到上限的子代理不再获得 `subagent`/`workflow` 工具。

### 记忆

```json
{ "memory": { "enabled": true } }
```

关闭后不注册 `memory_search`，也不建索引。

### Web

```json
{ "server": { "host": "127.0.0.1", "port": 5678, "token": "optional" } }
```

- 非回环 host 必须提供 token，否则**启动失败**；
- token 通过 `Authorization: Bearer` 或 `?token=` 传递（EventSource 不能设 header）。

### Web 搜索

```json
{
  "web": {
    "search": {
      "enabled": true,
      "provider": "deepseek-search-api",
      "baseUrl": "https://api.deepseek.com/v1/tools",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "count": 8,
      "maxQueries": 5,
      "requestsPerSecond": 5,
      "timeoutMs": 30000,
      "summaryMaxChars": 800,
      "maxRetries": 2,
      "retryDelayMs": 500,
      "cacheTtlMs": 300000
    }
  }
}
```

- `enabled=false` 时不注册 `web_search`；
- 没有可用搜索凭据时也不注册 `web_search`，`/api/config` 的 `webSearchReady=false`；
- `provider` 支持 `deepseek-search-api`（默认）和 `tavily`；切换后默认端点/凭据变量分别为
  `https://api.deepseek.com/v1/tools` + `DEEPSEEK_API_KEY`、`https://api.tavily.com` + `TAVILY_API_KEY`；
- 搜索凭据默认读取对应 provider 的环境变量，与聊天模型 provider 可独立配置；
- 非本机搜索地址必须使用 `https://`，本机 loopback 才允许 `http://`；
- `maxQueries` 最大为 10，并同步限制工具 schema；
- `requestsPerSecond` 控制同一搜索 provider 的请求速率；`timeoutMs` 覆盖响应体读取；
- 5xx/429/网络错误会按 `maxRetries` 和 `retryDelayMs` 指数退避重试；`cacheTtlMs` 是进程内短缓存
  的 TTL（只缓存成功结果）；
- 搜索请求禁止跟随重定向，避免凭据转发；
- 搜索结果属于外部不可信数据，不包含 API key，也不自动执行结果内容。

### 扩展

```json
{
  "plugins": ["./examples/plugins/word-count.mjs", "some-npm-plugin"],
  "skillsDirs": ["skills", "examples/skills"],
  "mcpServers": [
    {
      "name": "echo",
      "command": "node",
      "args": ["examples/mcp/echo-server.mjs"],
      "env": { "TOKEN": "..." },
      "cwd": "."
    }
  ],
  "instructions": ["PORTERAI.md", "AGENTS.md"]
}
```

路径解析：

- 插件相对路径 → 相对**配置文件所在目录**；
- 技能目录相对路径 → 相对配置文件所在目录；
- MCP 的 `command` 走 PATH；`args` 与 `cwd` 由子进程解析（默认 workspace）。

### 其它

| 字段 | 默认 | 说明 |
|---|---|---|
| `logLevel` | `info` | `debug` / `info` / `warn` / `error` |

## Provider 预设

| provider | 默认端点 | key 环境变量 |
|---|---|---|
| `deepseek` | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| `openai` | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| `ollama` | `http://127.0.0.1:11434/v1` | 不需要 |
| `lmstudio` | `http://127.0.0.1:1234/v1` | 不需要 |
| `vllm` | `http://127.0.0.1:8000/v1` | 不需要 |
| `custom` | 必须显式 `baseUrl` | `PORTERAI_API_KEY` |

**注意**：如果你把 `provider` 改成 `openai` 却仍用默认 `baseUrl`，程序会落到 OpenAI 的默认端点
（而不是继续打 DeepSeek），并在 `capabilities` 显示真实端点。反之亦然。

## 配置示例

### DeepSeek + 严格安全

```json
{
  "provider": "deepseek",
  "model": "deepseek-chat",
  "sandbox": "workspace-write",
  "approval": "strict",
  "maxSteps": 30,
  "compaction": { "maxContextTokens": 48000, "keepTail": 6 }
}
```

### 本地 Ollama

```json
{
  "provider": "ollama",
  "model": "qwen2.5-coder:14b",
  "baseUrl": "http://127.0.0.1:11434/v1",
  "streaming": true,
  "requestTimeoutMs": 300000
}
```

### 只读分析（演示/代码审查）

```json
{
  "sandbox": "read-only",
  "approval": "strict",
  "maxSteps": 20,
  "server": { "host": "127.0.0.1", "port": 5678 }
}
```

### CI / 无人值守

```json
{
  "sandbox": "workspace-write",
  "approval": "off",
  "maxSteps": 15,
  "server": { "host": "127.0.0.1", "port": 5678 }
}
```

`approval=off` 意味着所有需要人批准的调用都会被拒绝（fail-closed），而不是自动放行。
无人值守场景建议显式把命令规则收紧，而不是打开 `--approve`。

## 环境变量

见 [CLI · 环境变量](cli.md#环境变量)。

## 校验与排错

```powershell
porterai config     # 生效值 + 来源 + 告警
porterai doctor     # 目录/key/能力/会话
```

配置文件不是合法 JSON 时会直接失败并给出行号信息（由解析错误提供）。
