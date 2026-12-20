/**
 * PorterAI Harness · 审批通道
 *
 * `ask` 决策要有地方"问人"。CLI 用终端提示，Web 用 SSE + POST。
 * 三条纪律：
 *   - **没有应答者 = 拒绝**（fail-closed），绝不默认放行；
 *   - **超时 = 拒绝**，并记录是谁拒的（`timeout`），便于审计；
 *   - 请求与决定都进会话日志（`approval/requested` / `approval/decided`）。
 */

export interface ApprovalRequest {
  id: string
  sessionId: string
  callId: string
  tool: string
  reason: string
  code: string
  argsPreview: string
  createdAt: number
  expiresAt: number
}

export interface ApprovalRequestInput {
  sessionId: string
  callId: string
  tool: string
  reason: string
  code: string
  args: Record<string, unknown>
}

export interface ApprovalDecision {
  approved: boolean
  by: string
}

export interface ApprovalHandle {
  request: ApprovalRequest
  wait: Promise<ApprovalDecision>
}

export class ApprovalBroker {
  private readonly pending = new Map<
    string,
    { request: ApprovalRequest; resolve: (decision: ApprovalDecision) => void; timer: NodeJS.Timeout }
  >()
  private readonly timeoutMs: number
  private counter = 0
  private channel?: (request: ApprovalRequest) => void
  /** 有新请求时通知宿主（Web 广播 / CLI 打印） */
  onRequest?: (request: ApprovalRequest) => void
  /** 请求结算时通知（UI 收起弹窗） */
  onSettled?: (request: ApprovalRequest, decision: ApprovalDecision) => void

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? 300_000
  }

  get hasChannel(): boolean {
    return this.channel !== undefined
  }

  /** 注册"怎么问人"。没有它时，所有 ask 都会 fail-closed。 */
  setChannel(channel: ((request: ApprovalRequest) => void) | undefined): void {
    this.channel = channel
  }

  get pendingCount(): number {
    return this.pending.size
  }

  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((entry) => entry.request)
  }

  get(id: string): ApprovalRequest | undefined {
    return this.pending.get(id)?.request
  }

  /**
   * 发起请求并返回句柄。调用方必须 await `wait`（或让 UI 调 resolve）。
   * 没有 channel 时立即拒绝，避免"等人等到超时"。
   */
  request(input: ApprovalRequestInput): ApprovalHandle {
    this.counter += 1
    const id = `ap-${Date.now().toString(36)}-${this.counter}`
    const now = Date.now()
    const request: ApprovalRequest = {
      id,
      sessionId: input.sessionId,
      callId: input.callId,
      tool: input.tool,
      reason: input.reason,
      code: input.code,
      argsPreview: JSON.stringify(input.args).slice(0, 1_000),
      createdAt: now,
      expiresAt: now + this.timeoutMs,
    }
    if (this.channel === undefined) {
      return { request, wait: Promise.resolve({ approved: false, by: 'unavailable' }) }
    }
    const wait = new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, { approved: false, by: 'timeout' })
      }, this.timeoutMs)
      this.pending.set(id, { request, resolve, timer })
      try {
        this.channel?.(request)
        this.onRequest?.(request)
      } catch {
        this.settle(id, { approved: false, by: 'channel-error' })
      }
    })
    return { request, wait }
  }

  resolve(id: string, approved: boolean, by = 'user'): boolean {
    return this.settle(id, { approved, by })
  }

  private settle(id: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(id)
    if (entry === undefined) return false
    clearTimeout(entry.timer)
    this.pending.delete(id)
    this.onSettled?.(entry.request, decision)
    entry.resolve(decision)
    return true
  }

  /** 服务关闭时拒绝所有等待中的审批，避免悬挂 Promise。 */
  close(): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, { approved: false, by: 'shutdown' })
    }
    this.channel = undefined
  }
}
