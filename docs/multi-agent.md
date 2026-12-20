# 多智能体

> 什么时候该拆？一句话：**上下文该分离、工作可并行、或需要独立审查时**。

## 三种"并行"别混用

| 机制 | 解决什么 | 生命周期 | 共享上下文 |
|---|---|---|---|
| `bg_task` | 一条耗时命令 | 跨 step，完成后通知 | 否（只是命令） |
| `subagent` | 独立子任务 | 一轮或跨轮 | spawn 否 / fork 是 |
| `workflow` | 大规模扇出编排 | 一次工具调用 | 每个 agent 独立 |
| `goal` | 同一目标跨轮推进 | 多轮/多天 | 是（同一会话） |

## 子代理

### spawn vs fork

```json
{ "task": "统计 src/ 下每个模块的导出数量", "fork": false }
```

- **spawn**：干净日志，只带任务出发。适合独立调研/实现/审查。
- **fork**：把父会话已有事件复制进子会话。适合"接着我刚才的上下文继续"。

### 隔离原则

1. 子代理有自己的 `session.v1.jsonl`（header 里 `parentSessionId` 指向父会话）；
2. 有自己的 `Observations`（观测是运行时状态，不跨代理共享）；
3. 失败是**结果**，不是父循环异常；
4. 父日志只留一条 `tool/result`，不混入子会话事件。

### 工具

```text
subagent(task, fork=false)   启动，立即返回名字
wait_agent(name?, timeout)   等一个/全部；超时返回当前状态
list_agents()                列出状态
cancel_agent(name)           取消
```

完成时，下一步开头会注入一条 `job-notice`：

```text
[子代理 agent-1 done] 统计结果：...
```

即使不调用 `wait_agent`，父循环也会收到通知。

### 上限

```json
{ "multiAgent": { "enabled": true, "maxConcurrent": 4, "maxDepth": 2 } }
```

- 并发由信号量控制，超出的排队；
- 深度达到 `maxDepth` 的子代理不再获得 `subagent`/`workflow` 工具（防递归）；
- 父轮次取消时，子代理会被 abort；
- 每个子代理默认最多 20 步（取 `maxSteps` 与 20 的较小值）。

### 成本提示

子代理是**独立模型调用**。一次扇出 6 个子代理 ≈ 6 份输入 token。建议：

- 任务描述写清楚边界与产出格式；
- 不要用子代理做"读一个文件"这种主代理一步能做的事；
- 需要汇总时，让子代理输出结构化结果（列表/JSON），父代理只读结果。

## workflow

```js
phase('scan')
const files = ['a.ts', 'b.ts']
const results = await parallel([
  async () => await agent(`审查 ${files[0]}`),
  async () => await agent(`审查 ${files[1]}`),
])
const mapped = await pipeline([1, 2], async (n) => n * 10, async (n) => n + 1)
return results
```

可用能力：

| 函数 | 语义 |
|---|---|
| `agent(task)` | 起一个子代理并等待其最终答复 |
| `parallel(thunks)` | 并发执行，等待全部（受并发上限约束） |
| `pipeline(items, ...stages)` | 每个 item 顺序过 stage；**阶段间无屏障** |
| `log(msg)` / `phase(title)` | 记录过程（返回给模型） |
| `args` | 工具参数里的 JSON |

限制：

- 脚本 ≤ 20000 字符；
- 执行 ≤ 120s（`vm` 超时只覆盖同步部分，异步 Promise 可能继续——见限制）；
- `agent()` 同时最多 6 个；
- **`node:vm` 不是安全沙箱**，只用于模型自己写的本地脚本。

## 后台任务

```json
{ "command": "npm run build", "label": "build" }
```

- 立即返回 `job-1`；
- 完成/失败/取消都会在下一步注入通知；
- `job_output` 可等待（默认 30s），`job_kill` 杀进程树；
- 适合"编译/安装依赖/跑全量测试"这类几十秒到几分钟的操作。

## 观测与调试

```powershell
porterai inspect <parent-id>     # 父会话事件
porterai sessions --verbose      # 含子代理会话
porterai replay <child-id>       # 子代理自己的对话
```

父会话里能看到：

```text
tool/call   subagent {"task":"..."}
tool/result subagent 已启动子代理 agent-1...
user/message job-notice [子代理 agent-1 done] ...
```

## 常见错误

| 现象 | 原因 | 处理 |
|---|---|---|
| 子代理一直 queued | 并发已满 | 等父代理，或调大 `maxConcurrent` |
| 子代理看不到文件内容 | spawn 不继承历史，且它有自己的工具调用 | 在 task 里写清路径；或 fork |
| 递归爆栈 | 自定义深度未生效 | 检查 `maxDepth`；不要给子代理注入自定义 multi 工具 |
| 父会话拿不到结果 | 子代理失败 | `list_agents` 看 status/error；失败也是结果 |
