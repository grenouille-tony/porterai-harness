# 扩展示例

三个目录，分别演示 PorterAI 的三条扩展路径：

| 目录 | 扩展点 | 接入方式 |
|---|---|---|
| `plugins/` | 工具 + 策略（代码） | `porterai.config.json` 的 `plugins` |
| `skills/` | 知识（SKILL.md） | `skillsDirs` 指向的目录 |
| `mcp/` | 外部工具协议（JSON-RPC） | `mcpServers` |

## 快速试用

```powershell
# 在仓库根目录
Copy-Item examples\porterai.config.json porterai.config.json
porterai capabilities          # 应看到 word_count 工具、code-review 技能、echo MCP
porterai doctor
porterai demo
```

## 1. 插件

```json
{
  "plugins": ["./examples/plugins/word-count.mjs", "./examples/plugins/secret-guard.mjs"]
}
```

插件就是一个导出 `{ name, apply(host) }` 的模块：

```js
export default {
  name: 'my-plugin',
  apply(host) {
    host.registerTool({ name: 'my_tool', description: '...', parameters: { type: 'object' }, execute: async () => 'ok' })
    host.addPreHook(async (exec, next) => next())     // 安全策略
    host.addPostHook(async (exec, outcome, next) => next()) // 结果改写
    host.addPromptSection({ name: 'my-note', order: 60, text: '...' })
    host.addSkillDir('./my-skills')
  },
}
```

规则：
- 工具名不能与内置重名（会大声失败，而不是静默覆盖）；
- 声明 `mutating: true` 与 `paths()` 才会被沙箱/审批正确保护；
- 插件是**受信任的本地代码**，拥有进程权限；不要加载来路不明的插件。

## 2. 技能

```json
{ "skillsDirs": ["skills", "examples/skills"] }
```

一个技能 = 一个目录 + `SKILL.md`（带 YAML frontmatter）：

```markdown
---
name: code-review
description: 一句话描述（进提示词；正文按需加载）
---
# 正文
具体步骤、检查清单、输出模板……
```

模型只在需要时用 `skill` 工具取正文，所以技能可以写得很长。

## 3. MCP

```json
{
  "mcpServers": [
    { "name": "echo", "command": "node", "args": ["examples/mcp/echo-server.mjs"] }
  ]
}
```

`examples/mcp/echo-server.mjs` 是一个零依赖的 stdio MCP server，实现
`initialize` / `tools/list` / `tools/call`。接上后工具名是 `mcp__echo__echo`。

可以用任何语言的 MCP server 替换它（Python、Go、Rust 都行）——协议只看 stdin/stdout。
