/**
 * PorterAI Harness · 后台任务（jobs）
 *
 * 有些操作要跑几十秒（安装依赖、跑全量测试）。让整轮等它，模型只能干瞪眼；
 * 让它"后台跑 + 完成后通知"，循环才能继续做别的事。
 *
 * 关键设计：**完成不是轮询发现，而是通知注入**——job 结算时进入"待通知"集合，
 * 下一步开头作为 `job-notice` 消息进入历史。
 */

import type { Logger } from '../core/logger.js'
import { runShell } from '../tools/shell.js'

export type JobStatus = 'running' | 'done' | 'failed' | 'killed'

export interface JobRecord {
  id: string
  label: string
  kind: 'command' | 'custom'
  status: JobStatus
  output: string
  error?: string
  startedAt: number
  finishedAt?: number
  notified: boolean
  /** 只对 command 任务有意义 */
  exitCode?: number | null
  /** 命令输出被截断时，完整原始输出文件路径 */
  spillPath?: string
}

export interface JobStartOptions {
  label: string
  run: (signal: AbortSignal) => Promise<string>
}

export interface CommandJobOptions {
  label?: string
  command: string
  cwd: string
  timeoutMs?: number
  env?: Record<string, string>
  spillPath?: string
}

export class JobRegistry {
  private readonly jobs = new Map<string, JobRecord>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly runs = new Map<string, Promise<void>>()
  private counter = 0
  private readonly logger: Logger

  constructor(logger: Logger) {
    this.logger = logger.child('jobs')
  }

  start(options: JobStartOptions): JobRecord {
    this.counter += 1
    const id = `job-${this.counter}`
    const record: JobRecord = {
      id,
      label: options.label,
      kind: 'custom',
      status: 'running',
      output: '',
      startedAt: Date.now(),
      notified: false,
    }
    this.jobs.set(id, record)
    const controller = new AbortController()
    this.controllers.set(id, controller)
    this.runs.set(
      id,
      (async () => {
        try {
          record.output = await options.run(controller.signal)
          record.status = controller.signal.aborted ? 'killed' : 'done'
        } catch (error) {
          record.status = controller.signal.aborted ? 'killed' : 'failed'
          record.error = error instanceof Error ? error.message : String(error)
          record.output = record.error
        } finally {
          record.finishedAt = Date.now()
          this.logger.info('job settled', { id, status: record.status, ms: record.finishedAt - record.startedAt })
        }
      })(),
    )
    return record
  }

  startCommand(options: CommandJobOptions): JobRecord {
    let record: JobRecord
    record = this.start({
      label: options.label ?? `命令：${options.command.slice(0, 60)}`,
      run: async (signal) => {
        const result = await runShell({
          command: options.command,
          cwd: options.cwd,
          signal,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.spillPath === undefined ? {} : { spillPath: options.spillPath }),
          onOutput: (text) => {
            record.output += text
            if (record.output.length > 20_000) record.output = record.output.slice(record.output.length - 20_000)
          },
        })
        record.exitCode = result.code
        if (result.spillPath !== undefined) record.spillPath = result.spillPath
        if (result.aborted) throw new Error('后台任务已取消')
        if (result.timedOut) throw new Error(`后台任务超时：\n${result.output}`)
        if (result.code === null) throw new Error(result.output)
        return `退出码: ${result.code}（${result.durationMs}ms）\n${result.output}`
      },
    })
    record.kind = 'command'
    return record
  }

  list(): JobRecord[] {
    return [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt)
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id)
  }

  async wait(id: string): Promise<JobRecord | undefined> {
    const run = this.runs.get(id)
    if (run === undefined) return undefined
    await run
    return this.jobs.get(id)
  }

  kill(id: string): boolean {
    const controller = this.controllers.get(id)
    if (controller === undefined) return false
    controller.abort()
    return true
  }

  /** 取出所有"已结算但还没通知"的任务，并标记为已通知。 */
  takeSettled(): JobRecord[] {
    const settled: JobRecord[] = []
    for (const record of this.jobs.values()) {
      if (record.notified || record.status === 'running') continue
      record.notified = true
      settled.push(record)
    }
    return settled.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
  }

  close(): void {
    for (const controller of this.controllers.values()) controller.abort()
  }
}
