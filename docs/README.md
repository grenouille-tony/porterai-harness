# 文档索引

| 文档 | 读它做什么 |
|---|---|
| [快速开始](getting-started.md) | 10 分钟跑通第一个任务（Windows 优先） |
| [架构](architecture.md) | 模块、事件流、持久化、并发、扩展点 |
| [CLI](cli.md) | 所有命令、参数、退出码、环境变量 |
| [配置](configuration.md) | 字段、默认值、优先级、provider |
| [工具](tools.md) | 每个工具的参数、错误码、扩展建议 |
| [安全](security.md) | 威胁模型、沙箱、审批、密钥、SSRF、限制 |
| [扩展](extensions.md) | 插件、技能、MCP 三条路径 |
| [多智能体](multi-agent.md) | 子代理、后台任务、workflow |
| [长时运行](long-running.md) | 目标、定时、记忆、daemon |
| [Web UI 与 API](http-api.md) | 前端能力、HTTP 路由、SSE、鉴权 |
| [设计取舍](design-decisions.md) | 12 条 ADR：为什么不用另一个方案 |
| [开发](development.md) | 构建、测试、CI、发布、加工具 |
| [FAQ](faq.md) | 安装、key、锁、审批、端口、扩展的排查 |

## 按角色阅读

**第一次接触**
→ [快速开始](getting-started.md) → [README](../README.md) → [FAQ](faq.md)

**要把 agent 接进现有系统**
→ [架构](architecture.md) → [配置](configuration.md) → [扩展](extensions.md) → [安全](security.md)

**要部署到团队/生产环境**
→ [安全](security.md) → [长时运行](long-running.md) → [开发 · Windows 服务](development.md#windows-后台运行任务计划程序)

**做设计评审**
→ [设计取舍](design-decisions.md) → [架构](architecture.md) → [安全](security.md)
