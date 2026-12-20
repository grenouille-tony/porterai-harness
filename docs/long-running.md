# 长时运行：目标 / 定时 / 记忆

> "一问一答"之外的三件事：**做到哪了**（目标）、**什么时候做**（定时）、**上次说过什么**（记忆）。

## 一、目标（goal）

### 状态机

```text
[*] → active
        ├─ 需要人/等决策 ──► paused ──（条件恢复）──► active
        ├─ 缺外部条件 ────► blocked ─（条件恢复）──► active
        └─ 达成 ──────────► complete（终态）
```

| 当前状态 | 触发 | 下一状态 |
|---|---|---|
| active | 需要人/等决策 | paused |
| active | 缺外部条件（必须写 note） | blocked |
| active | 达成 | complete |
| paused | 条件恢复 | active |
| blocked | 条件恢复 | active |
| complete | — | 终态 |

只有 `active` 会续跑。目标不会“失败”——只会受阻或暂停。

### 数据

`.porterai/goals.json`：

```json
{
  "version": 1,
  "goals": [
    {
      "id": "goal-1",
      "objective": "整理 30 天销售数据并给出环比结论",
      "status": "active",
      "rounds": 2,
      "createdAt": 1765000000000,
      "updatedAt": 1765000600000,
      "changes": [
        { "at": 1765000000000, "round": 0, "status": "active" },
        { "at": 1765000300000, "round": 1, "status": "blocked", "note": "缺少上周出库数据" },
        { "at": 1765000600000, "round": 1, "status": "active", "note": "数据已补" }
      ],
      "sessionId": "s-20261212-..."
    }
  ]
}
```

设计：

- **状态变更只追加**（`changes`），能回答"为什么停、在第几轮停"；
- `rounds` 显式计数，不从消息数推断（历史会被压缩）；
- 原子写（临时文件 + rename）。

### 使用

```powershell
porterai goal create "把 docs/ 的过时截图替换成当前 UI"
porterai goal run goal-1 --rounds 3
porterai goal show goal-1
```

每一轮注入：

```text
继续推进目标：<objective>
这是第 N 轮。完成后用 update_goal 标记 complete；受阻就标记 blocked 并写清缺什么。
```

模型在会话里调用 `update_goal`（只有目标会话注册该工具）：

```json
{ "status": "blocked", "note": "缺少上周出库数据" }
```

### 与 daemon

```powershell
porterai daemon --goals
```

每 tick 最多推进**一个** active 目标的一轮，避免把 API 预算烧穿。
目标完成后不再续跑；需要人工确认时用 `paused`。

### 预算与安全

- `--rounds` 上限 20（CLI）；
- 续跑仍受 `maxSteps`、工具超时、审批约束；
- 长时间无人值守建议 `sandbox=workspace-write` + `approval=off`（只做安全操作），
  或把危险动作拆成人工确认的目标。

## 二、定时（schedule）

### 规则子集

```text
FREQ=MINUTELY|HOURLY|DAILY|WEEKLY
INTERVAL=n
BYHOUR=9,18          DAILY / WEEKLY
BYMINUTE=0,30        DAILY / WEEKLY
BYDAY=MO,TU,...      WEEKLY
```

示例：

```powershell
porterai schedule add "FREQ=HOURLY;INTERVAL=2" "检查 CI 状态"
porterai schedule add "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" "汇总昨日提交"
porterai schedule add "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=18" "发周报" --session s-...
```

### 补发语义

`due(now)` 是**推进式**的：

```text
下次触发：01:00
停机到 04:00 恢复
  → 触发一次，missed=3，nextAt=05:00
```

为什么只跑一次而不是补三次？避免恢复瞬间雪崩；`missed` 记录在条目里可审计。
业务上"漏巡检比多跑一次更糟"，但"多跑三次"也可能造成重复副作用，所以选择折中：
**报告 missed，执行一次**。

### 目标

- 默认 `target: new`：每次触发新建会话；
- `--session <id>`：复用已有会话（适合持续上下文的任务）；
- 会话被占用（另一个进程持有锁）时，该次触发失败并记日志，不阻塞其它规则。

### 数据

`.porterai/schedules.json`：

```json
{
  "version": 1,
  "entries": [
    {
      "id": "sched-1",
      "rrule": "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      "task": "汇总昨日提交",
      "target": { "kind": "new" },
      "parsed": { "freq": "DAILY", "interval": 1, "byHour": [9], "byMinute": [0] },
      "anchor": 1765000000000,
      "nextAt": 1765069200000,
      "enabled": true,
      "createdAt": 1765000000000
    }
  ]
}
```

### daemon

```powershell
porterai daemon                 # 只跑定时
porterai daemon --goals         # 同时推进目标
porterai daemon --tick 10000    # 10s 扫描
```

- 单实例锁 `.porterai/daemon.lock`（pid 存活检测，死锁自动接管）；
- 固定 tick；上一次 tick 未结束时跳过本次；
- SIGINT/SIGTERM 优雅停止；
- 日志在 `.porterai/logs/harness-*.jsonl`。

### 时区

按**主机本地时区**计算（含 DST 的自然日边界）。没有引入时区库；跨时区部署请把机器时区设对。
`rrule` 不支持 `TZID`。

## 三、记忆（memory）

### 设计

- **不引入向量库/嵌入模型**：离线可用、零依赖；
- 倒排索引：英文按词（≥2 字符），中文按**二元组**；
- 每个片段带 `sessionId`、`seq`、角色、原文（截断 1500 字符）；
- 索引在 `.porterai/memory/index.json`，启动不扫历史（懒构建）；
- 每轮结束增量索引当前会话。

### 使用

```powershell
porterai memory reindex
porterai memory search "退款政策"
porterai memory stats
```

模型侧：`memory_search({query, limit})` 返回：

```text
[s-20261201-ab12/user] 上个月的退款政策是什么？
---
[s-20261201-ab12/assistant] 退款需在 7 天内且不影响二次销售。
```

纪律：这是**证据**，模型引用时标 `sessionId`；不要让模型把检索结果当"自己记得"。

### 隐私

- 索引只在本机；
- 只索引 `user` / `assistant` 消息，不索引工具输出（避免密钥/大块代码）；
- 删除会话文件后，`reindex` 会移除对应片段；索引文件本身可直接删掉重建。

### 规模

- 最多 20000 个片段；
- 每次检索线性打分，毫秒级；
- 超过规模后建议换 SQLite FTS（路线图）。

## 四、组合示例：每日代码巡检

```powershell
# 1. 目标：把巡检结论沉淀成文档
porterai goal create "每天检查主分支测试与依赖告警，异常时写 docs/ops/incidents.md"

# 2. 定时：每天 9 点触发一次巡检
porterai schedule add "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" "运行测试与依赖审计；异常时更新 incident 文档并总结"

# 3. 守护进程
porterai daemon --goals
```

如果要长期作为 Windows 服务运行，可用"任务计划程序"启动 `porterai daemon`，
工作目录设为项目根目录；详见 [development.md](development.md)。
