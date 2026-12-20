# 贡献指南

感谢愿意一起把 PorterAI Harness 做得更好。这个项目最看重三件事：
**可审计、可诊断、边界清晰**。提交前请确认你的改动没有破坏它们。

## 先讨论，再动手

- **Bug / 小改动**：直接开 issue 或 PR。
- **新能力 / 行为变化**：先开 issue，说明使用场景、放在哪一层（core / tool / plugin / MCP / longrun）。
- **安全相关**：不要开公开 issue，见 [SECURITY.md](SECURITY.md)。

判断"该不该改内核"的标准：

> 如果这个能力可以写成插件、技能或 MCP server，就不应该改内核。

## 开发环境

```bash
git clone https://github.com/grenouille-tony/porterai-harness.git
cd porterai-harness
npm ci
npm run typecheck
npm test
```

- Node.js ≥ 20.11（推荐 22 LTS）
- 零运行时依赖是产品承诺，新增 `dependencies` 需要在 issue 里说明理由
- 源码是 ESM + strict TypeScript，导入必须带 `.js` 扩展

## 代码约定

- 注释解释**为什么**，不复述代码；
- 可预期失败用 `HarnessError` / `ToolFailure` 携带稳定错误码；
- 工具必须声明 `mutating`、`paths`、`isConcurrencySafe`（默认独占）；
- 不吞异常：要么交给流水线变成结果，要么大声失败；
- 不引入 `innerHTML`（Web UI 用 DOM 构建）；所有模型文本走 `textContent`；
- 新的对外行为必须同时更新 README/文档与测试。

## 测试

```bash
npm test
```

要求：

- 新工具/策略/协议必须有测试；
- 测试不调用真实 API（用 `createScriptedAdapter` / `createDynamicAdapter`）；
- 测试用临时目录，结束后清理；
- 成功与失败路径都要断言**错误码**，不是文案；
- 不要留下未清理的定时器（事件循环挂着会让测试变慢）。

## 提交与 PR

- 一个 PR 只做一件事；
- PR 描述写清：改了什么、为什么、怎么验证、风险与回滚；
- 勾选 PR 模板里的检查项；
- 如果改了 UI，附截图或描述（本仓库 CI 不跑浏览器）。

提交信息建议：

```text
feat(tools): add edit_file replace_all
fix(session): ignore torn tail instead of failing
docs(security): clarify approval fail-closed
test(multi): cover wait_agent timeout cleanup
```

## 文档

- 中文为主，英文 README 保持同步（至少命令与能力列表）；
- 新增配置字段 → `docs/configuration.md` 与 `porterai config` 输出；
- 新增工具 → `docs/tools.md` 与系统提示词里的工具说明；
- 设计取舍变化 → `docs/design-decisions.md` 加一条 ADR。

## 发布流程

维护者：

```powershell
npm run typecheck
npm test
.\scripts\build-release.ps1
git tag v0.1.1
git push origin v0.1.1
```

打 tag 后 GitHub Actions 会校验、打包并创建 Release。

## 行为准则

参与本项目即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
