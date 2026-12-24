# FAQ 与排障

## 安装

### 能安装到 D 盘吗？

可以。安装器默认装到 `%LOCALAPPDATA%\PorterAI`（通常在 C 盘），用 `-Prefix` 可以自选目录：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Prefix "D:\Tools\PorterAI"
```

脚本会把包安装到该目录，并把 `D:\Tools\PorterAI` 加入**用户级** PATH。卸载时用同一个目录：

```powershell
.\scripts\uninstall.ps1 -Prefix "D:\Tools\PorterAI"
```

注意：

- 双击 `install.cmd` 会走默认 C 盘路径；装 D 盘请用上面的命令行；
- 建议用 ASCII、无空格的本地固定磁盘路径（如 `D:\Tools\PorterAI`），不要用 U 盘/网络盘；
- 安装后不要直接移动目录；要换位置就重新安装并卸载旧目录；
- 之前装过默认 C 盘的话，先 `.\scripts\uninstall.ps1` 清掉旧 PATH 条目。

### 有 .exe 安装包吗？

目前没有。Windows 提供的是：

- `scripts/install.ps1`：PowerShell 安装器，支持 `-Prefix` 自定义目录；
- `scripts/install.cmd`：批处理双击包装器（不是 `.exe`），默认装 C 盘；
- `npm install -g porterai-harness`：发布到 npm 后可用；目前请用 Windows 安装器或仓库内 `npm start`。

如果需要真正的 `.exe`（带文件夹选择器、开始菜单、卸载项），可以用 Inno Setup 或 WiX 打包，
但需要考虑 Node 运行时（随包携带会让安装包变大）和代码签名（否则 SmartScreen 会警告）。
这是一个可以后续补的发布工程项，不影响现在用 PowerShell/npm 安装。

### `porterai` 不是内部或外部命令

1. 新开一个终端（PATH 修改只对新进程生效）；
2. 检查安装目录（如果用了 `-Prefix`，把路径换成你的）：

```powershell
Get-ChildItem "$env:LOCALAPPDATA\PorterAI"
```
3. 直接运行（自定义目录同理）：

```powershell
& "$env:LOCALAPPDATA\PorterAI\porterai.cmd" --version
```

4. 仍不行：重新跑 `install.ps1`，或手动把目录加进用户 PATH。

### `install.ps1` 被系统阻止

PowerShell 执行策略限制。用：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

或双击 `install.cmd`（内部已带 `-ExecutionPolicy Bypass`）。

### `npm install` 报 EPERM / 权限错误（Windows）

常见原因：npm 缓存目录被占用或权限异常。

```powershell
npm cache clean --force
npm install -g porterai-harness --cache "$env:TEMP\npm-cache"
```

公司代理/镜像：

```powershell
npm config set registry https://registry.npmmirror.com
```

### Node 版本过低

```text
Node.js 18.x is too old; 20.11+ is required
```

升级：

```powershell
winget upgrade OpenJS.NodeJS.LTS
```

## 模型与 API key

### `缺少 API key` / `LLM_NO_API_KEY`

```powershell
porterai auth set
# 或
$env:DEEPSEEK_API_KEY = "sk-..."
```

离线体验：`porterai run "..." --mock` 或 `porterai demo`。

### 401 / 403

- key 与 `baseUrl` 不匹配（把 OpenAI key 发到了 DeepSeek）；
- key 过期/额度用完；
- 公司网关需要额外 header（用 `headers` 配置）。

自检：

```powershell
porterai config          # 看 provider/baseUrl（key 已脱敏）
```

### 404 / `model not found`

- `baseUrl` 少了 `/v1`（OpenAI/OpenRouter/Ollama）；
- 模型名写错（需要 provider 的准确 id）；
- 本地 Ollama 没 pull 该模型：`ollama pull qwen2.5-coder:14b`。

### 连接超时 / `fetch failed`

- 代理：设置 `HTTPS_PROXY` / `HTTP_PROXY`；
- 端点不可达：`Test-NetConnection api.deepseek.com -Port 443`；
- 本地模型没启动：`curl http://127.0.0.1:11434/v1/models`。

`PORTERAI_DEBUG=1` 可以看到更完整的错误堆栈。

### 流式输出没有 usage

部分 provider 流式响应不返回 usage，UI 会显示 `≈`（本地估算）。这是预期行为。

## 会话与锁

### `会话正被进程 ... 使用` / `SESSION_LOCKED`

同一会话同时只允许一个写者。处理：

1. 关掉另一个终端里的 `porterai run/resume/chat`；
2. Web UI 默认空闲 15 分钟后释放；也可：

```powershell
# 找到会话 id 后
Invoke-RestMethod -Method Post http://127.0.0.1:5678/api/sessions/<id>/close
```

3. 确认进程已退出后，删除 `.porterai/sessions/<id>/session.lock`。

### 会话文件损坏

```powershell
porterai replay <id>      # 看可读前缀
porterai doctor           # 列出问题会话
```

中间行损坏会大声失败；最后一行残缺会自动忽略。不要手改 JSONL，除非你知道格式。

### 想删除某个会话

```powershell
Remove-Item -Recurse -Force .porterai\sessions\<id>
porterai memory reindex
```

### 恢复后重复执行了工具？

`repair()` 对"已开始但无结果"的调用标记为**结果未知**，提示模型核实而不是盲目重试。
但对于非幂等操作（例如已经发出的 HTTP 请求），仍需要人工确认外部状态。

## 审批

### 工具一直等待 / 最后被拒绝

- 没有审批页面在线 → 5 分钟超时 → 拒绝；
- CLI 非 TTY（例如 CI）没有审批通道 → 立即 `APPROVAL_UNAVAILABLE`；
- 想自动化：`--approve`（记录 `cli-auto`）或 `approval=off`（拒绝所有 ask）。

### Web 上没有弹窗

- 审批事件会广播给已连接的 Web 页面（子代理的审批也会显示）；确认页面没有断线，且审批没有被 `approval=off` 或超时关闭；
- 刷新页面后仍可看到 `/api/approvals` 里的待处理项。

## 安全边界

### 命令被拒绝

看错误码：

| 错误码 | 含义 |
|---|---|
| `DENIED_BY_POLICY` | 命中硬拒绝规则 |
| `PROTECTED_PATH` | 试图写 `.git` / `.porterai` |
| `SANDBOX_DENIED` | 路径越界（`checkPath` 的底层结果；可审批的越界通常会先转成授权弹窗） |
| `APPROVAL_UNAVAILABLE` / `APPROVAL_REJECTED` | 没有审批通道 / 用户拒绝或超时；沙箱越界也会走这里 |
| `TOOL_TIMEOUT` | 超时 |

不要用 `--danger` 绕过；先确认命令真的需要。

### `web_fetch` 拒绝访问

私有/回环地址被 SSRF 防护拦截。需要访问内网时，用 MCP 写一个受控工具，而不是放宽 web_fetch。

## Web UI

### 界面里能改工作区或权限吗？

可以。点右上角 **⚙ 运行设置**，修改模型、端点、API key、工作区、沙箱和审批模式，然后点「保存并应用」。
服务会用新配置重建运行环境并刷新页面；旧工作区的会话仍保留在原目录。

工作区与权限也可以用启动参数指定：

```powershell
porterai serve --cwd D:\my-project --read-only
porterai serve --cwd D:\my-project --sandbox=workspace-write
```

### 能切深色/浅色吗？

可以。右上角的主题按钮只在 **深色 ↔ 浅色** 之间切换；「运行设置」里也有同一个下拉框。
选择保存在浏览器 localStorage，不会影响其他人。

### 为什么看不到模型的思考过程？

思考内容来自模型返回的 `reasoning_content`。当前 DeepSeek API 里 `deepseek-chat` 不返回该字段；
请在运行设置里选择会返回它的模型，例如 `deepseek-flash`、`deepseek-v4-pro` 或 `deepseek-reasoner`。
返回后 Web UI 会显示可折叠的「思考过程」，CLI 也会流式打印灰色的思考内容。
DeepSeek 在携带 tools 的对话中会按 API 要求把历史 `reasoning_content` 一并回传，保持思考上下文和前缀缓存稳定。

### `.env` 放在仓库根目录为什么没生效？

PorterAI 读取的是**工作区**的 `.env`，不是启动命令所在目录的：

```text
<workspace>/.env
~/.porterai/.env
```

用 `--cwd D:\my-project` 时，工作区是 `D:\my-project`；请把 `.env` 放到该目录，或在页面「运行设置」里填 API key。
环境变量（包括由 `.env` 加载的）优先于 `~/.porterai/credentials.json`。

### 端口被占用

```powershell
porterai serve --port 6000
```

### 打开是空白页

- 浏览器控制台看报错；
- 确认 `web/` 文件存在（源码运行时）；
- 反向代理需要支持 SSE（关闭 buffering）。

### 局域网访问

```powershell
porterai serve --host 0.0.0.0 --token "long-random-token"
```

必须带 token；不要直接暴露到公网。

## 扩展

### 插件加载失败

- 路径相对**配置文件**，不是当前目录；
- 必须导出 `{ name, apply }`；
- 工具重名会启动失败（检查 `capabilities`）。

### MCP 连不上

```powershell
porterai capabilities     # mcp[].ok=false 会带错误
```

- 手动运行命令看 stderr：

```powershell
node examples\mcp\echo-server.mjs
```

- 确认 stdout 只有协议 JSON（日志写 stderr）；
- server 启动慢于 10 秒会超时。

## 性能与成本

### 一轮很慢

- 模型本身慢：换小模型/本地模型；
- 工具慢：`inspect` 看每个工具的 `durationMs`；
- 上下文太大：调小 `compaction.maxContextTokens` 或 `spillMaxChars`。

### token 花得多

- 减少 `maxSteps`；
- 用 `grep/glob` 而不是 `read_file` 整个大文件；
- 让子代理输出结构化短结果；
- 开启压缩并降低 `keepTail`。

## 数据与隐私

### 会话存在哪？

`<project>/.porterai/`。没有云端上传。

### 怎么彻底清理？

```powershell
Remove-Item -Recurse -Force .porterai
```

凭据：`Remove-Item ~/.porterai/credentials.json`。

### 日志里有代码片段，能分享吗？

可以，但先脱敏。日志默认对密钥做脱敏，但代码本身不会。

## 其它

### 中文乱码（Windows PowerShell 5.1）

```powershell
chcp 65001
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new()
```

或使用 Windows Terminal / PowerShell 7。

### `porterai demo` 失败

demo 是自检：失败说明安装或环境有问题。

```powershell
porterai doctor
node --version
```

把失败场景与输出贴到 issue（不要贴真实 key）。

### 如何完全卸载？

```powershell
.\scripts\uninstall.ps1
npm uninstall -g porterai-harness   # 如果当初用 npm 安装
```
