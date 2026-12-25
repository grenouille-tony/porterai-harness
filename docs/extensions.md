# 扩展：插件 / 技能 / MCP

> 三条路径解决三种不同的"加能力"：
>
> - **插件**：加代码（工具、策略、提示词、技能目录）；
> - **技能**：加知识（步骤、清单、输出模板）；
> - **MCP**：加外部系统（用任意语言写的工具服务）。

## 选哪条？

| 需求 | 推荐 | 理由 |
|---|---|---|
| 调内部 API / 数据库 | MCP | 进程隔离、语言无关、可复用 |
| 加一个本地工具 | 插件 | 直接拿 `ctx`，几行代码 |
| 改安全/合规规则 | 插件（pre hook） | 策略与工具同源，可审计 |
| 教 agent 一套流程 | 技能 | 不改代码，提示词按需加载 |
| 换模型/端点 | 配置 | 不用扩展 |

## 一、插件

### 最小插件

```js
// ./plugins/hello.mjs
export default {
  name: 'hello',
  version: '1.0.0',
  description: '示例插件',
  apply(host) {
    host.registerTool({
      name: 'hello',
      description: '打个招呼',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        additionalProperties: false,
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        return `hello, ${String(args.name ?? 'world')}`
      },
    })
    host.addPromptSection({ name: 'hello-note', order: 5000, text: '需要打招呼时用 hello 工具。' })
  },
}
```

```json
{ "plugins": ["./plugins/hello.mjs"] }
```

```powershell
porterai capabilities     # 应看到 hello (plugin)
```

### host API

| 方法 | 作用 |
|---|---|
| `registerTool(tool, origin?)` | 注册工具，返回 disposer |
| `addPreHook(hook)` | 执行前策略（可 allow/deny/ask） |
| `addPostHook(hook)` | 结果后处理（可替换内容或 block） |
| `addPromptSection(section)` | 加系统提示词段落（`name` 唯一、`order` 排序；可设 `complete` 完整替换） |
| `addSkillDir(dir)` | 加技能目录（相对插件调用处或绝对路径） |
| `log(level, message)` | 写结构化日志 |
| `tools` / `preHooks` / `postHooks` / `promptSections` | 只读访问（调试用） |

### 工具声明

```ts
interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>   // JSON Schema 子集
  mutating?: boolean                    // 是否改外部状态
  paths?: (args) => string[]            // 交给沙箱检查的路径
  isConcurrencySafe?: (args) => boolean // 只有明确 true 才并行
  category?: 'fs' | 'shell' | 'web' | 'agent' | 'memory' | 'plan' | 'mcp' | 'interaction' | 'other'
  timeoutMs?: number                   // 单次执行预算；缺省用 toolTimeoutMs
  promptSections?: PromptSection[]     // 工具可见时注入的系统提示词指导
  execute(args, ctx): Promise<string | { content: string; metadata?: Record<string, unknown> }>
}
```

`ctx`（ToolContext）里有：`cwd`、`sessionId`、`mode`、`observations`、`signal`、`stateDir`、
`spillDir`、`todos`、`logger`、`config`、`memory`、`loadSkill`、`skillNames`、`goal`、`web`、
`latestUserQuestion`、`askUser`（仅根会话：向用户提问并等人回答）。`web` 是共享的 search/fetch 服务，工具可通过它复用 provider、限速和缓存。
工具可返回字符串，或返回 `{content, metadata}`；metadata 只进入事件/投影供 UI 展示，不进入模型消息。

`promptSections` 与插件段落使用相同的 section 结构；工具 section 只在工具被 registry
收集为 active 时进入请求。内置 `read/write/edit/shell/web/todo` 等工具的指导由工具自己
提供，不再集中写在 `prompt.ts`。

### 策略钩子

```js
host.addPreHook(async (exec, next) => {
  if (exec.tool.name === 'run_cmd' && /rm\s+-rf/.test(String(exec.args.command))) {
    return { kind: 'deny', code: 'DENIED_BY_POLICY', reason: '组织规则：禁止 rm -rf' }
  }
  return next()   // 必须调用，否则短路
})
```

```js
host.addPostHook(async (exec, outcome, next) => {
  if (exec.tool.name === 'read_file' && outcome.content.includes('BEGIN PRIVATE KEY')) {
    return { kind: 'block', code: 'SECRET_BLOCKED', feedback: '内容像私钥，已阻止返回给模型' }
  }
  return next()
})
```

### 加载与失败

- 相对路径 → 相对**配置文件所在目录**；裸包名 → 从工作目录解析；
- 插件必须导出 `{ name, apply }`（或 default 导出），否则 `CONFIG_INVALID`；
- 插件重名/工具重名 → 启动失败（不是静默覆盖）；
- 插件初始化抛错 → 启动失败，并指出插件名与路径。

### 信任

插件在**当前进程**里运行，拥有用户权限。它不是沙箱。只加载你审查过的代码。

## 二、技能

### 目录结构

```text
skills/
└─ code-review/
   └─ SKILL.md
```

`SKILL.md`：

```markdown
---
name: code-review
description: 结构化代码审查：正确性/安全/可维护性/可测试性，结论必须带行号证据
---

# 正文（按需加载）

1. 先读真实实现……
2. 每条结论给 `path:line`……
```

规则：

- `name` 缺省用目录名；
- `description` 缺省用正文第一行；
- 同名技能保留第一个并告警；
- 递归最多 4 层；
- 正文最多 100KB（超出截断）。

### 渐进披露

上下文里只有：

```text
可用技能（需要具体步骤时，用 skill 工具按名字加载完整正文）：
- code-review: 结构化代码审查……
```

模型需要时调用 `skill({name:"code-review"})` 取全文。这样几十个技能也只占几百 token。

### 技能 vs 项目说明

- `PORTERAI.md`：**每次**都作为上下文快照注入，写项目级事实与硬约定；
- 技能：**按需**加载，写可复用的流程/清单。

## 三、MCP

### 配置

```json
{
  "mcpServers": [
    {
      "name": "echo",
      "command": "node",
      "args": ["examples/mcp/echo-server.mjs"],
      "env": { "OPTIONAL": "value" },
      "cwd": "."
    }
  ]
}
```

### 协议

stdio，一行一条 JSON-RPC 2.0：

```text
→ initialize          ← protocolVersion / serverInfo / capabilities
→ notifications/initialized
→ tools/list          ← tools[]（支持 cursor 分页）
→ tools/call          ← content[] / isError
```

工具名映射：`mcp__<server>__<tool>`。

### 失败行为

- 单个 server 连接失败**不会阻止启动**；
- 失败会记入日志，并出现在 `porterai capabilities` 与 `/api/capabilities` 的 `mcp[].ok=false`；
- 请求超时（默认 60s）→ `MCP_TIMEOUT`；
- server 进程退出 → 挂起请求立即失败，而不是永远等待。

### 写一个 MCP server

任何能读 stdin / 写 stdout 的程序都行。最小参考：

- [`examples/mcp/echo-server.mjs`](../examples/mcp/echo-server.mjs)（Node，零依赖）
- 或用官方 SDK：`@modelcontextprotocol/sdk`

要求：

1. stdout 只写协议 JSON；
2. 日志写 stderr；
3. 每行一个完整 JSON；
4. 实现 `initialize`、`tools/list`、`tools/call`。

## 提示词段落

默认段落（按 order，含内置插件）：

```text
-1000 identity
1100  tool:read         （read_file 可见时）
1150  tool:read_image   （read_image 可见时）
1200  tool:write        （write_file 可见时）
1250  tool:apply_patch  （apply_patch 可见时）
1300  tool:edit         （edit_file 可见时）
1350  tool:list_dir
1400  tool:glob
1500  tool:grep
1600  tool:shell        （run_cmd 可见时）
1700  tool:background   （后台任务工具可见时）
2000  tool:web_search   （web_search 可见时）
2100  tool:web_fetch    （web_fetch 可见时）
2300  tool:todo         （todo_write 可见时）
2800  tool:subagent     （子代理工具可见时）
2900  tool:workflow     （workflow 可见时）
5000+ 插件自定义段落
9000  ui:deliverable-file-references  （内置插件：最终回复与文件引用指导）
```

段落名不能重复；空段落会被丢弃。顺序由集中定义的 `PROMPT_ORDERS` 决定，和插件加载顺序无关；
`tool:*` 段落由工具定义提供，工具不可见时不会注入。完整参数仍由 API 的 `tools` 字段传递。
`porterai prompt` 可以查看组装结果与各段字符数。
核心不再生成默认的 `policy`/`scope` 段落；对应的 `PROMPT_ORDERS.POLICY`/`SCOPE` 排序槽保留给
需要模型可见策略的插件使用。
项目说明（`PORTERAI.md` / `AGENTS.md`）和技能目录作为 `instructions-context` /
`skills-context` 用户上下文消息注入，不占用系统提示词段落；`PROMPT_ORDERS.INSTRUCTIONS` /
`PROMPT_ORDERS.SKILLS` 排序槽也保留给插件使用。
`deliverable-file-references` 是默认挂载的内置插件，对应 DSH 的
`deliverable-file-references`；它通过 `ui:deliverable-file-references` section 贡献最终回复指导。

工具指导示例：

```ts
promptSections: [{
  name: 'tool:read',
  order: PROMPT_ORDERS.TOOL_READ,
  text: (ctx) => ctx.tools.includes('read_file') ? '修改前先读取；大文件用 offset/limit。' : '',
}]
```

当前未实现 DSH 的 agent-scoped section 覆盖和 `system-prompt/assemble` waterfall；
PorterAI 的插件段落是应用级全局贡献。若需要完全替换系统提示词，可使用 section 的 `complete: true`。

## 测试你的扩展

```powershell
porterai capabilities          # 能力是否出现、来源是否正确
porterai prompt                # 段落是否进入提示词
porterai doctor                # 配置/加载是否有告警
porterai run "用 hello 工具向 World 打招呼"
```

单元测试可以直接 import 库入口：

```js
import { ToolRegistry, loadPlugins } from 'porterai-harness'
```

（`loadPlugins` 需要构造 host；可参考 `test/ext.test.mjs`。）
