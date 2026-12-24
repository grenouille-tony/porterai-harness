# 开发指南

## 环境

- Node.js ≥ 20.11（CI 跑 20 与 22；本地推荐 22 LTS）
- npm ≥ 10
- Windows / macOS / Linux

```bash
git clone https://github.com/grenouille-tony/porterai-harness.git
cd porterai-harness
npm ci
npm run typecheck
npm test
```

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run build` | `tsc` 编译到 `dist/`（含 `.d.ts` 与 sourcemap） |
| `npm run typecheck` | 仅类型检查（`tsc --noEmit`） |
| `npm test` | build + `node:test`（75 个确定性用例 + 1 个 MCP stdio 集成用例） |
| `npm run test:only` | 不重新 build，直接跑测试 |
| `node scripts/smoke.mjs` | 走真实 CLI：version / doctor / demo |
| `node dist/cli/main.js demo` | 手动跑离线演示 |
| `npm run dev` | tsc watch |
| `npm pack --dry-run` | 检查发布内容 |

测试用 `node:test`，由 `scripts/test.mjs` 在同一进程内按文件名顺序加载所有 `*.test.mjs`。
原因：测试只依赖临时目录，不需要进程隔离；同一进程更快、跨 Node 20/22 都可用，也避免某些受限
环境里 `spawn` 子进程被拒绝（EPERM）。失败会让进程以退出码 1 结束。

其中一个 MCP stdio 用例会真实启动 `examples/mcp/echo-server.mjs`；在禁止子进程的环境里会自动 skip，
CI（Windows/Ubuntu）会实际执行它。

## 目录

```text
src/
  core/       事件、会话、持久化、循环、流水线、提示词、压缩、投影、并发
  llm/        adapter 契约、OpenAI 兼容实现、SSE、离线适配器、provider 预设
  tools/      工具契约、文件、命令、网页、计划、记忆、技能
  plugins/    默认挂载的内置插件（如 deliverable-file-references）
  security/   沙箱、观测、策略、审批、脱敏、spill
  ext/        注册表、插件、技能、MCP（transport/client/bridge/sample）
  multi/      任务、子代理、workflow、多智能体工具
  longrun/    目标、调度、记忆索引、daemon
  server/     HTTP + SSE
  cli/        参数、命令、终端 UI
  app.ts      组合根
  runtime.ts  会话运行时
  index.ts    库入口
web/          无构建步骤的前端（原生 ESM）
test/         node:test 用例
examples/     插件 / 技能 / MCP 示例
scripts/      安装器、构建、冒烟、发布
docs/         文档
```

## 加一个内置工具

1. 在 `src/tools/` 新建文件，导出 `ToolDefinition`；
2. 声明 `mutating`、`paths`、`isConcurrencySafe`；
3. 失败用 `ToolFailure(code, message)`；
4. 在 `src/tools/index.ts` 的 `createBuiltinTools` 里注册；
5. 写测试（参考 `test/app.test.mjs`）；
6. 更新 `docs/tools.md`。

```ts
export const myTool: ToolDefinition = {
  name: 'my_tool',
  description: '一句话说明它做什么、什么时候用',
  category: 'fs',
  mutating: true,
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  async execute(args, ctx) {
    // ctx.observations / ctx.signal / ctx.logger ...
    return 'ok'
  },
}
```

## 加一个扩展点

- 插件 host 接口在 `src/ext/registry.ts`；
- 提示词段落是 `{ name, order, text, complete? }`，内置 order 集中在 `core/prompt.ts` 的 `PROMPT_ORDERS`；
  工具可以通过 `ToolDefinition.promptSections` 贡献自己的指导；
- 策略是 `(exec, next) => PreDecision`；
- 新增扩展点时要问：**它是否让主循环认识了某个具体能力？** 如果是，位置错了。

## 调试一次运行

```powershell
porterai inspect <id>          # 事件、surface、遮蔽、用量
porterai replay <id>           # 重建消息
porterai project <id>          # UI 视图
Get-Content .porterai\logs\harness-*.jsonl -Tail 50
```

会话文件：`.porterai/sessions/<id>/session.v1.jsonl`。一行一个事件，可直接 `grep`。

## 测试约定

- 每个测试用 `makeConfig()` 建临时工作区，结束后清理；
- 需要模型时用 `createScriptedAdapter` / `createDynamicAdapter`，**不要打真实 API**；
- 服务端测试用端口 0；
- 断言错误码而不是错误文案；
- 任何"等待"都必须可在 1 秒内结束（避免测试挂住）。

## CI

`.github/workflows/ci.yml`：

- Windows + Ubuntu × Node 20/22；
- `npm ci` → `typecheck` → `test` → `pack --dry-run`；
- Windows 额外跑 CLI 冒烟与安装器（本地 prefix，不改 PATH）。

## 发布

```powershell
npm run typecheck
npm test
.\scripts\build-release.ps1     # 产出 release/*.tgz + SHA256SUMS
```

打 tag（`v0.1.1`）后 `.github/workflows/release.yml` 会自动：

1. 校验（typecheck + test）；
2. `npm pack`；
3. 生成 checksums；
4. 创建 GitHub Release 并附上 tgz 与安装脚本。

## Windows 后台运行（任务计划程序）

1. 创建基本任务 → 触发器"登录时"或"每天"；
2. 操作：启动程序
   - 程序：`C:\Users\<you>\AppData\Local\PorterAI\porterai.cmd`
   - 参数：`daemon --goals`
   - 起始于：你的项目目录
3. 勾选"不管用户是否登录都运行"需要保存密码。

日志在项目 `.porterai/logs/`。停止：结束 `node` 进程或删除 `.porterai/daemon.lock`（确认进程已退出）。

## 上传到 GitHub

```bash
git init
git add .
git commit -m "feat: initial PorterAI Harness"
git branch -M main
git remote add origin https://github.com/grenouille-tony/porterai-harness.git
git push -u origin main
```

`.gitignore` 已排除 `node_modules/`、`dist/`、`.porterai/`、`.env`、测试临时目录。
CI 会在 push 后自动跑 Windows/Ubuntu 测试。

## 发布前检查清单（上传 GitHub / npm 前）

- [ ] 确认 `package.json`、README、`.github` 里的仓库地址与 GitHub 仓库一致；
- [ ] 确认 `LICENSE` 的版权署名（默认是 "PorterAI Harness contributors"，可改成你的名字）；
- [ ] `npm run typecheck && npm test && node scripts/smoke.mjs`；
- [ ] 在 Windows 上跑一次 `scripts/install.ps1 -Prefix <临时目录> -NoPath`；
- [ ] `npm pack --dry-run` 检查包内容（不应包含 `.porterai/`、`.env`、测试临时目录）；
- [ ] 确认没有提交 `.env`、API key、私有笔记或内部文档；
- [ ] 打 tag `v0.1.0`，让 Release workflow 生成产物。

## 代码风格

- TypeScript strict + `noUncheckedIndexedAccess`；
- ESM，导入必须带 `.js` 扩展；
- 注释解释"为什么"，不是"做了什么"；
- 不引入运行时依赖（保持零依赖是产品承诺）；
- 新的对外行为必须进文档与测试。

## 性能备忘

- 每条事件 fsync（`sessionFsync:false` 可关）；
- 会话列表线性扫描；几千个会话内可接受；
- 压缩前估算 token（O(messages)）；
- Web 每次事件重新拉投影；消息很多时是全量渲染（当前规模足够）。

## 贡献

见 [CONTRIBUTING.md](../CONTRIBUTING.md)。
