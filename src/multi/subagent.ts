/**
 * PorterAI Harness · 子代理
 *
 * 两种子代理，差别只在"初始历史"：
 *   - **spawn**：干净上下文，只带着任务出发（独立子任务，互不污染）；
 *   - **fork**：继承父会话已有事件（"接着我刚才的上下文继续"）。
 *
 * 三条隔离原则：
 *   1. 子代理有自己的日志（父日志只留一条 tool/result，不混入子会话事件）；
 *   2. 子代理有自己的观测登记（观测是运行时状态，不该跨代理共享）；
 *   3. 子代理的失败是**结果**，不是父循环的异常。
 *
 * 并发上限由信号量控制；父轮次被取消时，子代理也应收敛（由 runtime 调 close）。
 */

import type { Logger } from '../core/logger.js'
import { Semaphore } from '../core/concurrency.js'

export type SubagentStatus = 'queued' | 'running' | 'done' | 'failed' | 'killed'

export interface SubagentStartRequest {
  task: string
  fork: boolean
  /** 可选：指定名字（默认 agent-1、agent-2…） */
  name?: string
}

export interface SubagentRunResult {
  sessionId: string
  answer: string
  history: number
  error?: string
}

export type SubagentRunner = (request: SubagentStartRequest) => Promise<SubagentRunResult>

export interface AgentRecord {
  name: string
  task: string
  fork: boolean
  sessionId: string
  status: SubagentStatus
  output: string
  error?: string
  history: number
  startedAt: number
  finishedAt?: number
  notified: boolean
  parentSessionId: string
}

export interface SubagentRegistryOptions {
  runner: SubagentRunner
  logger: Logger
  maxConcurrent: number
  parentSessionId: string
}

export class SubagentRegistry {
  private readonly agents = new Map<string, AgentRecord>()
  private readonly runs = new Map<string, Promise<void>>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly semaphore: Semaphore
  private readonly runner: SubagentRunner
  private readonly logger: Logger
  private readonly parentSessionId: string
  private counter = 0

  constructor(options: SubagentRegistryOptions) {
    this.runner = options.runner
    this.logger = options.logger.child('subagents')
    this.semaphore = new Semaphore(options.maxConcurrent)
    this.parentSessionId = options.parentSessionId
  }

  spawn(request: SubagentStartRequest): AgentRecord {
    this.counter += 1
    const name = request.name ?? `agent-${this.counter}`
    if (this.agents.has(name)) throw new Error(`子代理重名: ${name}`)
    const record: AgentRecord = {
      name,
      task: request.task,
      fork: request.fork,
      sessionId: '',
      status: 'queued',
      output: '',
      history: 0,
      startedAt: Date.now(),
      notified: false,
      parentSessionId: this.parentSessionId,
    }
    this.agents.set(name, record)
    const controller = new AbortController()
    this.controllers.set(name, controller)

    const run = (async () => {
      const release = await this.semaphore.acquire()
      try {
        if (controller.signal.aborted) {
          record.status = 'killed'
          return
        }
        record.status = 'running'
        const result = await this.runner({ ...request, name })
        record.sessionId = result.sessionId
        record.output = result.answer
        record.history = result.history
        record.status = result.error === undefined ? 'done' : 'failed'
        if (result.error !== undefined) record.error = result.error
      } catch (error) {
        record.status = controller.signal.aborted ? 'killed' : 'failed'
        record.output = error instanceof Error ? error.message : String(error)
        record.error = record.output
      } finally {
        release()
        record.finishedAt = Date.now()
        this.logger.info('subagent settled', { name, status: record.status, ms: record.finishedAt - record.startedAt })
      }
    })()
    this.runs.set(name, run)
    return record
  }

  async wait(name: string): Promise<AgentRecord> {
    const run = this.runs.get(name)
    const record = this.agents.get(name)
    if (run === undefined || record === undefined) throw new Error(`未知子代理: ${name}`)
    await run
    return record
  }

  list(): AgentRecord[] {
    return [...this.agents.values()]
  }

  get(name: string): AgentRecord | undefined {
    return this.agents.get(name)
  }

  /** 取消一个仍在跑/排队的子代理；返回是否找到。 */
  cancel(name: string): boolean {
    const controller = this.controllers.get(name)
    if (controller === undefined) return false
    controller.abort()
    const record = this.agents.get(name)
    if (record !== undefined && (record.status === 'running' || record.status === 'queued')) {
      record.status = 'killed'
      record.finishedAt = record.finishedAt ?? Date.now()
    }
    return true
  }

  /** 已结束但还没通知父会话的子代理（父循环会在下一步注入 job-notice）。 */
  takeSettled(): AgentRecord[] {
    const settled: AgentRecord[] = []
    for (const record of this.agents.values()) {
      if (record.notified || record.status === 'running' || record.status === 'queued') continue
      record.notified = true
      settled.push(record)
    }
    return settled.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
  }

  close(): void {
    for (const controller of this.controllers.values()) controller.abort()
  }
}
