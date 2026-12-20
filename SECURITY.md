# 安全策略

## 支持的版本

| 版本 | 安全更新 |
|---|---|
| 0.1.x | ✅ |

## 报告漏洞

**不要公开开 issue。** 请使用 GitHub 的私密漏洞报告：

> Repository → Security → Advisories → **Report a vulnerability**

如果无法使用该入口，请开一个**不含细节**的 issue，说明"需要安全联系方式"，维护者会私下联系。

请尽量提供：

- 受影响版本与平台；
- 复现步骤（最小化）；
- 影响（越权/任意文件写/命令执行/信息泄露…）；
- 你的修复建议（可选）。

我们会在 72 小时内确认，并在修复后与你协商披露时间。

## 威胁模型

**受信任**（拥有当前用户权限）：

- PorterAI 进程本身；
- 你安装的插件；
- 你配置的 MCP server；
- 你批准执行的命令。

**不受信任**：

- 模型输出；
- 仓库内容、网页内容、issue/PR 文本；
- 工具与 MCP 的返回内容；
- 任何未经过你审查的扩展代码。

### 防护范围

- 路径越界（含 `..`、符号链接、Windows junction）；
- 写 `.git` / `.porterai`；
- 危险命令；
- 无审批通道时的敏感操作（fail-closed）；
- 密钥进入工具参数/日志/配置输出；
- Web 未授权访问（非回环必须 token）；
- `web_fetch` 的 SSRF（私网/回环/重定向逐跳校验）。

### 明确不在范围内

- 操作系统/内核漏洞；
- 恶意插件或 MCP server（它们就是你的代码）；
- 提示注入导致模型做出**低风险但错误**的业务决策；
- `sandbox=danger-full-access` 下的越权；
- 多租户隔离（当前不支持）；
- DNS rebinding 的完全防御；
- 模型 provider 的数据处理政策。

## 加固清单（部署方）

- [ ] 用最小权限的普通用户运行，不要用 Administrator/root；
- [ ] 保持 `sandbox=workspace-write`（只读场景用 `read-only`）；
- [ ] 生产/企业环境用 `approval=strict` 或 `off`，不要用 `--approve`；
- [ ] Web 只绑 `127.0.0.1`；需要远程访问时用 SSH 隧道/反向代理 + token；
- [ ] API key 用环境变量或 `porterai auth set`，不要提交到仓库；
- [ ] 只加载审查过的插件与 MCP server；
- [ ] 定期清理 `.porterai/`（包含代码片段与工具输出）；
- [ ] 不要把 `.porterai/` 或日志上传到公开位置；
- [ ] 关注依赖（当前运行时零依赖，只需关注 Node 本身）。

## 已知限制

- 进程内 agent，不是 VM/容器沙箱；
- 命令策略是正则匹配，不是完整 shell 解析；
- 无法阻止模型"合理地"改错文件——需要代码审查与人在回路；
- 单用户、无多租户配额与审计汇聚。

这些限制在 [docs/security.md](docs/security.md) 中有更完整的讨论。
