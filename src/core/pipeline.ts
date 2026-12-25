/**
 * PorterAI Harness · 工具执行流水线
 *
 * 顺序（缺一不可）：
 *
 *   tool/call（loop 在调用前写）
 *     → lookup
 *     → 参数校验（INVALID_ARGS）
 *     → pre-execute waterfall（沙箱路径 / 危险命令 / 密钥 / 严格审批）
 *     → ask 时问审批通道；没有应答者就失败即关闭
 *     → execute waterfall（超时、取消）
 *     → 工具体（变更类工具在这里过观测门禁）
 *     → post-execute waterfall（落盘大输出、替换内容、block 转错误）
 *     → result 观察者（只读，失败不影响结果）
 *     → tool/result（loop 写）
 *
 * 两个最容易写错的语义：
 *   1. waterfall 必须调用 `next()` 才会继续；不调用等于短路（这是特性，不是 bug）。
 *   2. deny 不执行工具体，但仍然产出一个 isError 结果——模型要看到"为什么被拒"。
 */

import { HarnessError, toHarnessError } from '../core/errors.js'
import { validateArgs, type JsonSchema } from '../core/schema.js'
import type { ImagePart, ToolCall } from '../core/types.js'
import { ToolFailure, type ToolDefinition, type ToolOutput } from '../tools/types.js'

export const TOOL_ERRORS = {
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
  INVALID_ARGS: 'INVALID_ARGS',
  DENIED_BY_POLICY: 'DENIED_BY_POLICY',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_REJECTED: 'APPROVAL_REJECTED',
  APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE',
  TOOL_TIMEOUT: 'TOOL_TIMEOUT',
  TOOL_ABORTED: 'TOOL_ABORTED',
  TOOL_FAILED: 'TOOL_FAILED',
  POLICY_FAILED: 'POLICY_FAILED',
} as const

export interface ToolExecution {
  readonly call: ToolCall
  readonly tool: ToolDefinition
  readonly args: Record<string, unknown>
  readonly cwd: string
  readonly sessionId: string
  readonly turn: number
  readonly step: number
}

export type PreDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; code: string }
  | { kind: 'ask'; reason: string; code: string }

export type PostDecision =
  | { kind: 'accept'; content?: string }
  | { kind: 'block'; feedback: string; code: string }

export interface ToolOutcome {
  content: string
  isError: boolean
  error?: { name: string; code: string }
  durationMs?: number
  metadata?: Record<string, unknown>
  images?: ImagePart[]
}

export type PreHook = (exec: ToolExecution, next: () => Promise<PreDecision>) => Promise<PreDecision>
export type PostHook = (
  exec: ToolExecution,
  outcome: ToolOutcome,
  next: () => Promise<PostDecision>,
) => Promise<PostDecision>
export type ResultObserver = (exec: ToolExecution, outcome: ToolOutcome) => void

export type Phase =
  | 'lookup'
  | 'validate'
  | 'pre-execute'
  | 'approval'
  | 'execute'
  | 'post-execute'
  | 'result'

export interface PipelineOptions {
  pre?: readonly PreHook[]
  post?: readonly PostHook[]
  observers?: readonly ResultObserver[]
  /** 每次调用的执行预算 */
  timeoutMs: number
  /** ask 的应答者。缺省 = 没有审批通道 = 失败即关闭 */
  approve?: (exec: ToolExecution, request: { reason: string; code: string }) => Promise<boolean>
  /** 观测钩子：只用于 trace，不参与决策 */
  onPhase?: (phase: Phase, exec: ToolExecution, detail?: string) => void
}

export interface ExecuteInput {
  call: ToolCall
  tools: readonly ToolDefinition[]
  cwd: string
  sessionId: string
  turn: number
  step: number
  /** 整轮取消信号（用户中断 / 服务关闭） */
  signal?: AbortSignal
  /** 工具体需要的能力（沙箱模式、观测登记、取消信号由流水线提供） */
  run(args: Record<string, unknown>, exec: ToolExecution, signal: AbortSignal): Promise<string | ToolOutput>
}

export class ToolPipeline {
  private readonly options: PipelineOptions

  constructor(options: PipelineOptions) {
    this.options = options
  }

  async execute(input: ExecuteInput): Promise<ToolOutcome> {
    const { call } = input
    const tool = input.tools.find((candidate) => candidate.name === call.name)
    if (tool === undefined) {
      const suggestion = suggestToolName(call.name, input.tools)
      return failure(
        TOOL_ERRORS.UNKNOWN_TOOL,
        `未知工具: ${call.name}。当前没有这个工具${suggestion === undefined ? '' : `；最接近的可用工具是 ${suggestion}。请改用 ${suggestion}`}。`,
        'ToolNotFoundError',
      )
    }

    const exec: ToolExecution = {
      call,
      tool,
      args: call.args,
      cwd: input.cwd,
      sessionId: input.sessionId,
      turn: input.turn,
      step: input.step,
    }

    // ① 参数校验：不可信输入挡在最前面。
    const violations = validateArgs(tool.parameters as JsonSchema, call.args)
    if (violations.length > 0) {
      this.options.onPhase?.('validate', exec, violations.join('; '))
      return failure(
        TOOL_ERRORS.INVALID_ARGS,
        `invalid arguments: ${violations.join('; ')}`,
        'InvalidArgsError',
      )
    }

    // ② pre-execute waterfall。
    let decision: PreDecision
    try {
      decision = await this.runPre(exec, 0)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failure(TOOL_ERRORS.POLICY_FAILED, `策略执行失败（已拒绝该调用）：${message}`, 'PolicyError')
    }
    this.options.onPhase?.('pre-execute', exec, decision.kind)
    if (decision.kind === 'deny') {
      return failure(decision.code, decision.reason, 'PolicyDeniedError')
    }

    // ③ ask：问审批通道；没有通道就拒绝（fail-closed）。
    if (decision.kind === 'ask') {
      this.options.onPhase?.('approval', exec, decision.reason)
      if (this.options.approve === undefined) {
        return failure(
          TOOL_ERRORS.APPROVAL_UNAVAILABLE,
          `这次调用需要人工批准，但当前没有可用的审批通道，已拒绝（fail-closed）：${decision.reason}`,
          'ApprovalError',
        )
      }
      let allowed = false
      try {
        allowed = await this.options.approve(exec, { reason: decision.reason, code: decision.code })
      } catch (error) {
        return failure(
          TOOL_ERRORS.APPROVAL_UNAVAILABLE,
          `审批通道出错，调用被拒绝：${toHarnessError(error).message}`,
          'ApprovalError',
        )
      }
      if (!allowed) {
        return failure(TOOL_ERRORS.APPROVAL_REJECTED, `人工拒绝了这次调用：${decision.reason}`, 'ApprovalError')
      }
    }

    // ④ 执行（外面包一层超时/取消）。工具可声明自己的预算（例如等人回答的交互工具）。
    const startedAt = Date.now()
    const budgetMs = tool.timeoutMs ?? this.options.timeoutMs
    const executed = await this.runWithBudget(exec, input, budgetMs)
    executed.durationMs = Date.now() - startedAt

    // ⑤ post-execute waterfall：accept 可替换内容，block 会把结果变成错误。
    let post: PostDecision
    try {
      post = await this.runPost(exec, executed, 0)
    } catch (error) {
      return {
        ...executed,
        content: `${executed.content}\n\n[后置策略失败] ${toHarnessError(error).message}`,
        isError: true,
        error: { name: 'PostPolicyError', code: 'POST_POLICY_FAILED' },
      }
    }
    this.options.onPhase?.('post-execute', exec, post.kind)
    const outcome: ToolOutcome =
      post.kind === 'block'
        ? {
            content: post.feedback,
            isError: true,
            error: { name: 'PostPolicyError', code: post.code },
            durationMs: executed.durationMs,
          }
        : { ...executed, ...(post.content === undefined ? {} : { content: post.content }) }

    // ⑥ 观察者：只读通知，坏掉不能改变结果。
    for (const observer of this.options.observers ?? []) {
      try {
        observer(exec, outcome)
      } catch {
        // 观察者是它自己的问题。
      }
    }
    this.options.onPhase?.('result', exec, outcome.error?.code ?? 'ok')
    return outcome
  }

  private async runPre(exec: ToolExecution, index: number): Promise<PreDecision> {
    const hook = this.options.pre?.[index]
    if (hook === undefined) return { kind: 'allow' }
    return hook(exec, () => this.runPre(exec, index + 1))
  }

  private async runPost(exec: ToolExecution, outcome: ToolOutcome, index: number): Promise<PostDecision> {
    const hook = this.options.post?.[index]
    if (hook === undefined) return { kind: 'accept' }
    return hook(exec, outcome, () => this.runPost(exec, outcome, index + 1))
  }

  /**
   * 执行 + 时间预算。
   *
   * 超时**不能**依赖工具体自己检查信号：卡死的调用必须由外面放弃等待，
   * 否则整轮就卡住了。到点返回 TOOL_TIMEOUT，同时 abort 让实现清理（例如 kill 子进程）。
   */
  private async runWithBudget(exec: ToolExecution, input: ExecuteInput, budgetMs: number): Promise<ToolOutcome> {
    const controller = new AbortController()
    let timedOut = false
    let timer: NodeJS.Timeout | undefined
    const onOuterAbort = (): void => controller.abort()
    if (input.signal?.aborted === true) controller.abort()
    input.signal?.addEventListener('abort', onOuterAbort, { once: true })

    const timeout = new Promise<ToolOutcome>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        resolve(
          failure(
            TOOL_ERRORS.TOOL_TIMEOUT,
            `工具执行超过 ${budgetMs}ms，已中止`,
            'ToolTimeoutError',
          ),
        )
      }, budgetMs)
    })

    const running = (async (): Promise<ToolOutcome> => {
      try {
        const raw = await input.run(exec.args, exec, controller.signal)
        if (typeof raw === 'string') return { content: raw, isError: false }
        return {
          content: raw.content,
          isError: false,
          ...(raw.metadata === undefined ? {} : { metadata: raw.metadata }),
          ...(raw.images === undefined || raw.images.length === 0 ? {} : { images: [...raw.images] }),
        }
      } catch (error) {
        if (timedOut) {
          return failure(
            TOOL_ERRORS.TOOL_TIMEOUT,
            `工具执行超过 ${budgetMs}ms，已中止`,
            'ToolTimeoutError',
          )
        }
        if (error instanceof ToolFailure) {
          return { content: error.message, isError: true, error: { name: error.infoName, code: error.code } }
        }
        if (error instanceof HarnessError) {
          return {
            content: error.message,
            isError: true,
            error: { name: error.name, code: error.code },
          }
        }
        if (controller.signal.aborted) {
          return failure(TOOL_ERRORS.TOOL_ABORTED, '调用已取消', 'AbortError')
        }
        const message = error instanceof Error ? error.message : String(error)
        const code = (error as NodeJS.ErrnoException).code
        return failure(TOOL_ERRORS.TOOL_FAILED, code === undefined ? message : `${code}: ${message}`, 'ToolError')
      }
    })()

    try {
      return await Promise.race([running, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      input.signal?.removeEventListener('abort', onOuterAbort)
    }
  }
}

function failure(code: string, message: string, name: string): ToolOutcome {
  return { content: message, isError: true, error: { name, code } }
}

const TOOL_NAME_ALIASES: Record<string, string> = {
  run_command: 'run_cmd',
  execute_command: 'run_cmd',
  shell: 'run_cmd',
  bash: 'run_cmd',
  pwsh: 'run_cmd',
  powershell: 'run_cmd',
  cmd: 'run_cmd',
}

function normalizedToolName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0] ?? 0
    previous[0] = i
    for (let j = 1; j <= right.length; j += 1) {
      const saved = previous[j] ?? 0
      previous[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (previous[j - 1] ?? 0) + 1,
        diagonal + (left[i - 1] === right[j - 1] ? 0 : 1),
      )
      diagonal = saved
    }
  }
  return previous[right.length] ?? Math.max(left.length, right.length)
}

function suggestToolName(name: string, tools: readonly ToolDefinition[]): string | undefined {
  const available = tools.map((tool) => tool.name)
  const alias = TOOL_NAME_ALIASES[name.toLowerCase()]
  if (alias !== undefined && available.includes(alias)) return alias
  const target = normalizedToolName(name)
  let best: { name: string; distance: number } | undefined
  for (const candidate of available) {
    const normalized = normalizedToolName(candidate)
    const distance = normalized === target ? 0 : editDistance(target, normalized)
    if (best === undefined || distance < best.distance) best = { name: candidate, distance }
  }
  if (best === undefined) return undefined
  const limit = Math.max(2, Math.floor(Math.max(target.length, normalizedToolName(best.name).length) * 0.45))
  return best.distance <= limit ? best.name : undefined
}
