/**
 * PorterAI Harness · 目标（goals）
 *
 * 目标不是待办（todo）：待办是"要做的事"，目标是"正在推进、有状态、有轮次"的过程。
 * 目标不会"失败"，只会**受阻（blocked）**或**暂停（paused）**；完成要显式记录。
 *
 * 两条与日志一致的纪律：
 *   - 状态变更**只追加**到 `changes`，不覆盖历史（"为什么停、在第几轮停"可查）；
 *   - `rounds` 显式计数，不靠消息条数推——历史会被压缩，消息数不等于推进次数。
 *
 * 目标是**持久化**的（`.porterai/goals.json`），重启后 active 目标还在。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { HarnessError } from '../core/errors.js'

export type GoalStatus = 'active' | 'paused' | 'blocked' | 'complete'

export interface GoalChange {
  at: number
  round: number
  status: GoalStatus
  note?: string
}

export interface Goal {
  id: string
  objective: string
  status: GoalStatus
  rounds: number
  createdAt: number
  updatedAt: number
  changes: GoalChange[]
  /** 目标续跑使用的会话（没有则每轮新建） */
  sessionId?: string
}

interface GoalsFile {
  version: 1
  goals: Goal[]
}

export class GoalStore {
  private readonly path: string
  private readonly goals = new Map<string, Goal>()
  private counter = 0

  constructor(path: string) {
    this.path = path
    this.load()
  }

  private load(): void {
    if (!existsSync(this.path)) return
    let parsed: GoalsFile
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8')) as GoalsFile
    } catch (error) {
      throw new HarnessError('STATE_CORRUPT', `目标文件损坏：${this.path}`, { cause: error })
    }
    if (parsed.version !== 1 || !Array.isArray(parsed.goals)) {
      throw new HarnessError('STATE_CORRUPT', `目标文件版本不支持：${this.path}`)
    }
    for (const goal of parsed.goals) {
      this.goals.set(goal.id, goal)
      const numeric = Number(goal.id.replace(/^goal-/, ''))
      if (Number.isFinite(numeric)) this.counter = Math.max(this.counter, numeric)
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const data: GoalsFile = { version: 1, goals: [...this.goals.values()] }
    const temp = `${this.path}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    renameSync(temp, this.path)
  }

  create(objective: string, now = Date.now()): Goal {
    const text = objective.trim()
    if (text === '') throw new HarnessError('CONFIG_INVALID', '目标内容不能为空')
    this.counter += 1
    const goal: Goal = {
      id: `goal-${this.counter}`,
      objective: text,
      status: 'active',
      rounds: 0,
      createdAt: now,
      updatedAt: now,
      changes: [{ at: now, round: 0, status: 'active' }],
    }
    this.goals.set(goal.id, goal)
    this.save()
    return goal
  }

  get(id: string): Goal {
    const goal = this.goals.get(id)
    if (goal === undefined) throw new HarnessError('CONFIG_INVALID', `未知目标: ${id}`)
    return goal
  }

  list(): Goal[] {
    return [...this.goals.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  /** 下一轮的续跑提示；只有 active 才有下一轮。 */
  nextRoundPrompt(id: string): string | null {
    const goal = this.get(id)
    if (goal.status !== 'active') return null
    goal.rounds += 1
    goal.updatedAt = Date.now()
    this.save()
    return (
      `继续推进目标：${goal.objective}\n` +
      `这是第 ${goal.rounds} 轮。完成后用 update_goal 标记 complete；受阻就用 update_goal 标记 blocked 并写清缺什么。`
    )
  }

  update(id: string, status: GoalStatus, note?: string, now = Date.now()): Goal {
    const goal = this.get(id)
    goal.status = status
    goal.updatedAt = now
    goal.changes.push({ at: now, round: goal.rounds, status, ...(note === undefined ? {} : { note }) })
    this.save()
    return goal
  }

  /** 绑定续跑会话（同一目标的多轮共享上下文）。 */
  attachSession(id: string, sessionId: string): Goal {
    const goal = this.get(id)
    goal.sessionId = sessionId
    goal.updatedAt = Date.now()
    this.save()
    return goal
  }
}
