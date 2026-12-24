# 快速开始

> 目标：10 分钟内从零跑到第一个真实任务；没有 API key 也能先跑离线演示。

## 0. 前置条件

| 项 | 要求 |
|---|---|
| Node.js | **≥ 20.11**（推荐 22 LTS） |
| 系统 | Windows 10/11、macOS、Linux |
| 终端 | Windows 推荐 Windows Terminal / PowerShell 7 |
| 模型 | DeepSeek、OpenAI、OpenRouter、Ollama、vLLM、LM Studio 等任意 OpenAI 兼容端点 |

检查：

```powershell
node --version    # v22.x
npm --version     # 10.x
```

没有 Node？Windows 可用 `winget install OpenJS.NodeJS.LTS`，或从 <https://nodejs.org/> 下载。

## 1. 安装

> 在仓库目录里试用，最短路径是 `npm start`：第一次自动安装依赖、构建并启动 Web UI；
> API key、工作区、模型、端点、沙箱都可以在页面右上角「运行设置」里配置。

### Windows 一键（推荐）

不需要管理员权限。**不想装 C 盘？用 `-Prefix` 自选目录**（例如 D 盘，很多人会这样选）：

```powershell
# 自定义安装目录（推荐装到 D:\Tools\PorterAI 这类非系统盘）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Prefix "D:\Tools\PorterAI"
```

使用默认目录（`%LOCALAPPDATA%\PorterAI`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

脚本会：

1. 检查 Node 版本（`-InstallNode` 可让 winget 代装）；
2. 安装到指定目录（默认 `%LOCALAPPDATA%\PorterAI`）；
3. 把该目录加入**用户级** PATH；
4. 执行 `porterai --version` 自检。

`install.cmd` 是批处理包装器（不是 `.exe`），双击会用默认 C 盘目录；要装 D 盘请用上面的命令行。

新开一个终端后：

```powershell
porterai --version
```

卸载时使用同一个目录：

```powershell
.\scripts\uninstall.ps1 -Prefix "D:\Tools\PorterAI"
```

> 目前没有 `.exe` 安装包。Windows 可用 PowerShell 安装器、npm 或源码；需要图形化安装器可以后续用 Inno Setup / WiX 打包。

### npm（尚未发布）

目前 npm 上还没有这个包；请先用上面的 Windows 安装器，或在仓库里 `npm start`。
发布后才会支持：

```powershell
npm install -g porterai-harness
porterai start
```

### 从源码

```bash
git clone https://github.com/grenouille-tony/porterai-harness.git
cd porterai-harness
npm ci
npm run build
node dist/cli/main.js --version
```

## 2. 先离线跑一遍（不需要 key）

```powershell
porterai demo
```

你会看到六个场景。重点看三个：

- `security`：越界路径、危险命令、无审批通道分别返回什么错误码；
- `resume`：模拟进程在工具执行中崩溃，重新打开后如何补记；
- `multi`：子代理各自独立会话，父会话只收到结果。

## 3. 配置模型

### 方式 A：环境变量（最快）

```powershell
# DeepSeek
$env:DEEPSEEK_API_KEY = "sk-..."

# 永久写入当前用户（PowerShell）
[Environment]::SetEnvironmentVariable("DEEPSEEK_API_KEY", "sk-...", "User")
```

### 方式 B：凭据文件（推荐）

```powershell
porterai auth set
porterai auth status
```

凭据写到 `~/.porterai/credentials.json`，不进项目、不会被提交。

### 方式 C：本地模型

```json
{
  "provider": "ollama",
  "model": "qwen2.5-coder:14b",
  "baseUrl": "http://127.0.0.1:11434/v1"
}
```

Ollama 不需要 key。其它 OpenAI 兼容网关同理，改 `baseUrl` + `model` 即可。

## 4. 初始化一个项目

```powershell
cd D:\my-project
porterai init
```

生成：

```text
porterai.config.json     模型/沙箱/压缩/并发/扩展
PORTERAI.md              给 agent 的项目说明（自动作为上下文注入）
.env.example             密钥模板
skills/example/SKILL.md  示例技能
.porterai/               运行状态（已 gitignore）
```

先编辑 `PORTERAI.md`，写清楚：

- 项目是做什么的；
- 构建/测试命令；
- 不能碰的目录或操作；
- 代码风格与提交约定。

这比在每次对话里重复说明有效得多。

## 5. 体检

```powershell
porterai doctor
```

看到 `环境可用` 即可。它会检查：

```text
Node 版本 / 平台 / 工作目录可写 / 状态目录可写
配置来源与告警 / API key / 模型端点
工具 / 技能 / 插件 / MCP / 会话完整性 / daemon 锁
```

## 6. 跑第一个任务

```powershell
porterai run "读一下 README 和 package.json，用三句话说明这个项目，并列出最需要关注的 3 个文件。"
```

你会看到：

```text
PorterAI Harness v0.1.0
deepseek:deepseek-chat · workspace-write · 审批 auto · D:\my-project
session s-...

▸ turn 1 · step 1
  → read_file path=README.md
  ✓ read_file 5ms · # My Project
...
完成 · 3 步 · 输入 6.2k / 输出 380 token · 4.1s
```

下一步：

```powershell
porterai inspect <session-id>   # 看每一步事件
porterai replay <session-id>    # 重放对话（不调用模型）
```

## 7. 打开 Web UI

```powershell
porterai serve
```

浏览器打开 <http://127.0.0.1:5678>。

- 左侧：会话列表、工作区、能力面板；
- 中间：消息、工具卡片、计划进度、流式输出；
- 底部：任务输入、停止；
- 右上角：深色/浅色主题切换、⚙ 运行设置（API key、工作区、模型、端点、沙箱、审批）；
- 遇到需要审批的命令：弹出审批框（批准只对这一次生效）。

默认只监听本机。要暴露到局域网必须设 token：

```powershell
porterai serve --host 0.0.0.0 --token "一个足够长的随机字符串"
```

## 8. 交互式对话

```powershell
porterai chat
```

```text
/new      新建会话
/prompt   查看系统提示词
/sessions 列出会话
/cancel   取消当前轮次
/exit     退出
```

## 9. 长时运行（可选）

```powershell
# 目标：跨轮推进
porterai goal create "把 docs/ 里的过时截图全部替换成当前 UI"
porterai goal run goal-1 --rounds 3

# 定时：每天 9 点生成摘要
porterai schedule add "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" "汇总昨天的 git 提交并给出风险提示"
porterai daemon --goals
```

`daemon` 是单实例的；Ctrl+C 优雅退出。

## 10. 常见问题（快速版）

| 现象 | 处理 |
|---|---|
| `缺少 API key` | `porterai auth set` 或设 `DEEPSEEK_API_KEY`；离线用 `--mock` |
| `401` / `403` | key 与 `baseUrl` 不匹配（例如把 OpenAI key 配到 DeepSeek） |
| `会话正被进程 ... 使用` | 另一个终端/Web 打开了同一会话；关闭它，或等 Web 空闲释放（15 分钟），或 `POST /api/sessions/:id/close` |
| 命令被拒绝 | 看错误码：`DENIED_BY_POLICY`（规则）、`APPROVAL_UNAVAILABLE`（没有审批通道）、`TOOL_TIMEOUT` |
| Web 页面打不开 | `porterai doctor` 看端口；`--port` 换一个 |
| 安装后命令找不到 | 新开终端；或把 `%LOCALAPPDATA%\PorterAI` 加进 PATH |

完整排查见 [FAQ](faq.md)。

## 卸载

```powershell
.\scripts\uninstall.ps1
```

项目里的 `.porterai/` 不会被删除（会话是你的数据）。需要时手动删：

```powershell
Remove-Item -Recurse -Force .porterai
```

## 接下来读什么

- [架构](architecture.md)：为什么是事件日志、一次工具调用的完整路径；
- [安全](security.md)：沙箱边界与审批模型；
- [扩展](extensions.md)：加一个自己的工具/MCP；
- [设计取舍](design-decisions.md)：每个"为什么"。
