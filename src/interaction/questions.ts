/**
 * PorterAI Harness · 向用户提问的通道（ask_user_question 的下层）
 *
 * 审批问的是"能不能做"，提问问的是"用户想要什么"——两者共用同一种交互形态：
 * CLI 用终端提示，Web 用 SSE + POST。
 * 三条纪律与审批一致：
 *   - **没有应答者 = 不假装回答过**（fail-closed）：返回 `unavailable`，工具据此报错；
 *   - **超时 = 没回答**（`timeout`），不把等待当成默认同意；
 *   - 请求与结果都进会话日志（`question/requested` / `question/answered`）。
 */

import type { QuestionAnswer, QuestionItem } from '../core/types.js'

export interface QuestionRequest {
  id: string
  sessionId: string
  questions: QuestionItem[]
  createdAt: number
  expiresAt: number
}

export interface QuestionRequestInput {
  sessionId: string
  questions: QuestionItem[]
}

export type QuestionOutcomeKind =
  | 'answered'
  | 'cancelled'
  | 'timeout'
  | 'unavailable'
  | 'channel-error'
  | 'shutdown'

export interface QuestionOutcome {
  kind: QuestionOutcomeKind
  answers?: QuestionAnswer[]
  by?: string
}

export interface QuestionHandle {
  request: QuestionRequest
  wait: Promise<QuestionOutcome>
}

export class QuestionBroker {
  private readonly pending = new Map<
    string,
    { request: QuestionRequest; resolve: (outcome: QuestionOutcome) => void; timer: NodeJS.Timeout }
  >()
  private readonly timeoutMs: number
  private counter = 0
  private channel?: (request: QuestionRequest) => void
  /** 有新问题时通知宿主（Web 广播 / CLI 打印） */
  onRequest?: (request: QuestionRequest) => void
  /** 问题结算时通知（UI 收起弹窗） */
  onSettled?: (request: QuestionRequest, outcome: QuestionOutcome) => void

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? 600_000
  }

  get hasChannel(): boolean {
    return this.channel !== undefined
  }

  /** 注册"怎么问用户"。没有它时，所有提问都会返回 `unavailable`。 */
  setChannel(channel: ((request: QuestionRequest) => void) | undefined): void {
    this.channel = channel
  }

  get pendingCount(): number {
    return this.pending.size
  }

  list(): QuestionRequest[] {
    return [...this.pending.values()].map((entry) => entry.request)
  }

  get(id: string): QuestionRequest | undefined {
    return this.pending.get(id)?.request
  }

  /**
   * 发起提问并返回句柄。调用方必须 await `wait`（或让 UI 调 resolve / cancel）。
   * 没有 channel 时立即返回 `unavailable`，避免"等人等到超时"。
   */
  request(input: QuestionRequestInput): QuestionHandle {
    this.counter += 1
    const id = `q-${Date.now().toString(36)}-${this.counter}`
    const now = Date.now()
    const request: QuestionRequest = {
      id,
      sessionId: input.sessionId,
      questions: input.questions,
      createdAt: now,
      expiresAt: now + this.timeoutMs,
    }
    if (this.channel === undefined) {
      return { request, wait: Promise.resolve({ kind: 'unavailable', by: 'unavailable' }) }
    }
    const wait = new Promise<QuestionOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, { kind: 'timeout', by: 'timeout' })
      }, this.timeoutMs)
      this.pending.set(id, { request, resolve, timer })
      try {
        this.channel?.(request)
        this.onRequest?.(request)
      } catch {
        this.settle(id, { kind: 'channel-error', by: 'channel-error' })
      }
    })
    return { request, wait }
  }

  /** 用户提交回答。`by` 记录谁答的（cli / web / test）。 */
  resolve(id: string, answers: readonly QuestionAnswer[], by = 'user'): boolean {
    return this.settle(id, { kind: 'answered', answers: [...answers], by })
  }

  /** 取消等待（用户中断、工具超时、通道关闭等）。 */
  cancel(id: string, by = 'cancelled'): boolean {
    return this.settle(id, { kind: 'cancelled', by })
  }

  private settle(id: string, outcome: QuestionOutcome): boolean {
    const entry = this.pending.get(id)
    if (entry === undefined) return false
    clearTimeout(entry.timer)
    this.pending.delete(id)
    this.onSettled?.(entry.request, outcome)
    entry.resolve(outcome)
    return true
  }

  /** 服务关闭时取消所有等待中的提问，避免悬挂 Promise。 */
  close(): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, { kind: 'shutdown', by: 'shutdown' })
    }
    this.channel = undefined
  }
}
