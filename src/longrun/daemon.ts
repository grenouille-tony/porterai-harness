/**
 * PorterAI Harness · 长时守护进程
 *
 * 把"定时拉起"与"目标续跑"接成一个真正的后台循环：
 *   - 单实例锁（`.porterai/daemon.lock`）：避免两个 daemon 同时抢同一个会话；
 *   - 固定 tick（默认 30s）扫描到点的 schedule；每条规则一次 tick 最多跑一次，
 *     错过的次数记录在 `missed` 里；
 *   - 可选目标续跑：每 tick 最多推进一个 active 目标的一轮，避免把 API 预算烧穿；
 *   - 优雅停止：清 interval、拒绝挂起审批、释放锁。
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HarnessError } from '../core/errors.js'
import type { Logger } from '../core/logger.js'
import type { Goal } from './goals.js'
import type { ScheduleEntry, ScheduleStore } from './scheduler.js'

export interface DaemonRunner {
  /** 执行一次到点的定时任务 */
  runSchedule(entry: ScheduleEntry, missed: number): Promise<void>
  /** 推进一个 active 目标的一轮（返回最终状态） */
  runGoal(goal: Goal): Promise<{ status: string }>
}

export interface DaemonOptions {
  stateDir: string
  schedules: ScheduleStore
  runner: DaemonRunner
  logger: Logger
  /** 扫描间隔，默认 30s */
  tickMs?: number
  /** 目标列表（不传则不跑目标） */
  goals?: { list(): Goal[] }
  runGoals?: boolean
  now?: () => number
}

interface DaemonLock {
  pid: number
  startedAt: number
}

export class Daemon {
  private readonly options: DaemonOptions
  private readonly logger: Logger
  private readonly lockPath: string
  private timer?: NodeJS.Timeout
  private ticking = false
  private stopped = true
  private lockHeld = false

  constructor(options: DaemonOptions) {
    this.options = options
    this.logger = options.logger.child('daemon')
    this.lockPath = join(options.stateDir, 'daemon.lock')
  }

  get running(): boolean {
    return !this.stopped
  }

  start(): void {
    if (!this.stopped) return
    this.acquireLock()
    this.stopped = false
    const tickMs = this.options.tickMs ?? 30_000
    this.timer = setInterval(() => {
      void this.tick()
    }, tickMs)
    this.logger.info('daemon started', { tickMs, runGoals: this.options.runGoals === true })
    void this.tick()
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.releaseLock()
    this.logger.info('daemon stopped')
  }

  /** 扫描一次；测试可以直接调用，不需要 start()。 */
  async tick(): Promise<void> {
    if (this.ticking) {
      this.logger.warn('上一次 tick 还没结束，跳过本次')
      return
    }
    this.ticking = true
    try {
      const now = this.options.now?.() ?? Date.now()
      const fired = this.options.schedules.due(now)
      for (const { entry, missed } of fired) {
        this.logger.info('schedule fired', { id: entry.id, task: entry.task.slice(0, 80), missed })
        try {
          await this.options.runner.runSchedule(entry, missed)
        } catch (error) {
          this.logger.error('schedule run failed', {
            id: entry.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      if (this.options.runGoals === true && this.options.goals !== undefined) {
        const active = this.options.goals.list().find((goal) => goal.status === 'active')
        if (active !== undefined) {
          try {
            await this.options.runner.runGoal(active)
          } catch (error) {
            this.logger.error('goal round failed', {
              id: active.id,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
    } finally {
      this.ticking = false
    }
  }

  private acquireLock(): void {
    mkdirSync(this.options.stateDir, { recursive: true })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        writeFileSync(this.lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { flag: 'wx' })
        this.lockHeld = true
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new HarnessError('DAEMON_ALREADY_RUNNING', `无法创建 daemon 锁：${this.lockPath}`, { cause: error })
        }
        const existing = readLock(this.lockPath)
        if (existing !== undefined && processAlive(existing.pid)) {
          throw new HarnessError(
            'DAEMON_ALREADY_RUNNING',
            `已有 daemon 在运行（pid=${existing.pid}）。同一工作目录只允许一个 daemon。`,
            { details: { pid: existing.pid } },
          )
        }
        try {
          unlinkSync(this.lockPath)
        } catch {
          // 另一个进程可能刚清理掉。
        }
      }
    }
    throw new HarnessError('DAEMON_ALREADY_RUNNING', `无法获得 daemon 锁：${this.lockPath}`)
  }

  private releaseLock(): void {
    if (!this.lockHeld) return
    this.lockHeld = false
    try {
      if (existsSync(this.lockPath)) unlinkSync(this.lockPath)
    } catch {
      // 忽略：锁文件清理失败不影响退出。
    }
  }
}

function readLock(path: string): DaemonLock | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DaemonLock>
    if (typeof parsed.pid !== 'number') return undefined
    return { pid: parsed.pid, startedAt: parsed.startedAt ?? 0 }
  } catch {
    return undefined
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
