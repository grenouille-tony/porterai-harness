/**
 * PorterAI Harness · agent 循环
 *
 * 一轮（turn）= 若干步（step）。每步：收割通知 → 追加运行时上下文 → 需要时压缩 →
 * 调模型 → 执行工具（有界并发）→ 落结果。模型不再调用工具时结束。
 *
 * 这个循环刻意保持"薄"：它不解析厂商协议、不决定审批、不做沙箱判断。
 * 那些都在 adapter / pipeline / policies 里——所以换模型不改循环，换安全策略也不改。
 */

import type { LlmAdapter } from '../llm/adapter.js'
import type { ToolDefinition, ToolContext } from '../tools/types.js'
import type { ImagePart, TokenUsage } from './types.js'
import type { SessionLog } from './session.js'
import type {
  MessageSource,
  RequestHeaderSnapshot,
  SessionEvent,
  SessionEventMap,
  SessionEventType,
  TurnEndReason,
} from './events.js'
import type { ToolPipeline, ToolExecution, ToolOutcome } from './pipeline.js'
import type { SandboxMode } from '../security/sandbox.js'
import type { Observations } from '../security/observation.js'
import type { PromptAssembler, PromptContext } from './prompt.js'
import {
  NO_INSTRUCTIONS_CONTEXT,
  NO_SKILLS_CONTEXT,
  TimeContext,
  renderInstructionsContext,
  renderSkillsContext,
  type RuntimeContext,
} from './context.js'
import { orderTools } from './tool-order.js'
import type { CompactionOptions, CompactionRecord } from './compaction.js'
import { compactIfNeeded } from './compaction.js'
import { planGroups, runGroups } from './concurrency.js'
import { HarnessError } from './errors.js'
import { estimateMessagesTokens } from './tokens.js'

const FINALIZATION_NOTE = (maxSteps: number): string =>
  `本轮步数预算已用尽（这是最后一轮收尾，共 ${maxSteps} 步）。` +
  '不要再调用任何工具或继续调查；请基于已有证据直接给出最终回答。' +
  '如果任务已完成，说明修改和验证结果；如果尚未完成，请明确说明已完成部分、阻塞原因和下一步。'

const FINALIZATION_FALLBACK = (maxSteps: number): string =>
  `已达到最大步数 ${maxSteps}，模型没有生成本轮最终回答。请查看轨迹中的已有结果，继续任务或调整 maxSteps 后重试。`

export interface LoopHooks {
  onStep?(turn: number, step: number): void
  onAssistantDelta?(delta: string): void
  onReasoningDelta?(delta: string): void
  /** 流式响应中途失败、适配器准备重试时，清理已展示的瞬态输出 */
  onStreamReset?(): void
  onToolCall?(call: { id: string; name: string; args: Record<string, unknown> }, turn: number, step: number): void
  onToolResult?(
    call: { id: string; name: string; args: Record<string, unknown> },
    outcome: ToolOutcome,
    turn: number,
    step: number,
  ): void
  onCompaction?(record: CompactionRecord): void
  /** 每步开始前的自定义检查（例如服务端发现会话被取消） */
  beforeStep?(turn: number, step: number): void
}

export interface LoopOptions {
  adapter: LlmAdapter
  tools: readonly ToolDefinition[]
  session: SessionLog
  pipeline: ToolPipeline
  sandbox: SandboxMode
  observations: Observations
  prompt: PromptAssembler
  promptContext: PromptContext
  runtime: RuntimeContext
  /** 模型可见工具顺序；缺省按名称字典序，配置时按列出顺序并在 <unlisted-tools> 插入其余工具 */
  toolOrder?: readonly string[]
  /** 当前会话可能出现的工具名全集；用于校验 toolOrder 中的名称 */
  knownToolNames?: readonly string[]
  /** 时间采样器；不传时为本次 turn 创建默认实例（首次注入，之后按 10 分钟刷新） */
  timeContext?: TimeContext
  compaction: CompactionOptions | null
  cwd: string
  task: string
  maxSteps: number
  /** 工具执行所需的共享上下文（signal/sessionId/cwd 由循环覆盖） */
  toolContext: ToolContext
  maxParallelToolCalls?: number
  /** 每步开头收割的通知（后台任务/子代理完成） */
  drainNotices?: () => string[]
  signal?: AbortSignal
  hooks?: LoopHooks
  taskSource?: MessageSource
  /** 用户随本轮任务附带的图片（仅用于任务消息本身） */
  taskImages?: ImagePart[]
  /** provider/model 与采样配置；用于请求头快照。旧调用方可不传 model，会从 promptContext 推断。 */
  requestMeta?: {
    provider: string
    model: string
    temperature?: number
    maxOutputTokens?: number
    streaming?: boolean
  }
}

export interface TurnResult {
  turn: number
  answer: string
  steps: number
  ended: TurnEndReason
  usage: TokenUsage
}

export async function runTurn(options: LoopOptions): Promise<TurnResult> {
  const { session } = options
  const hooks = options.hooks ?? {}
  const timeContext = options.timeContext ?? new TimeContext()
  timeContext.seed(lastTimeSampleAt(session))
  const record = <T extends SessionEventType>(type: T, data: SessionEventMap[T]): SessionEvent =>
    session.append(type, data)

  const turn = session.nextTurn()
  const specs = orderTools(
    options.tools,
    options.toolOrder,
    options.knownToolNames === undefined ? undefined : new Set(options.knownToolNames),
  ).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const limit = options.maxParallelToolCalls ?? 4
  const usage: TokenUsage = { input: 0, output: 0, estimated: false }
  const repeatThresholds = new Set([3, 5, 8])
  let repeatKey: string | undefined
  let repeatCount = 0
  /** 用函数读取，避免 TS 对 `options.signal?.aborted` 做跨 await 的窄化。 */
  const aborted = (): boolean => options.signal?.aborted === true
  const runtimeContextText = options.runtime.render({
    workspace: options.cwd,
    sandbox: options.sandbox,
    approval: options.promptContext.approval,
    model: options.promptContext.model,
    platform: options.promptContext.platform,
  })
  const instructionsContextText = renderInstructionsContext(options.promptContext.instructions ?? [])
  const skillsContextText = renderSkillsContext(options.promptContext.skills ?? [])

  /** 稳定上下文只在内容变化时追加；压缩可能遮蔽它，调用方会在压缩后再次执行本函数。 */
  const ensureContextMessage = (source: MessageSource, text: string): void => {
    const previous = session.lastUserMessageNode(source)
    const previousEvent = previous === undefined ? undefined : session.eventAt(previous)
    if (previousEvent?.type === 'user/message' && previousEvent.data.text === text) return
    record('user/message', { text, source })
  }
  const injectStableContexts = (): void => {
    ensureContextMessage('runtime-context', runtimeContextText)
    if (instructionsContextText !== undefined) {
      ensureContextMessage('instructions-context', instructionsContextText)
    } else if (session.lastUserMessageNode('instructions-context') !== undefined) {
      ensureContextMessage('instructions-context', NO_INSTRUCTIONS_CONTEXT)
    }
    if (skillsContextText !== undefined) {
      ensureContextMessage('skills-context', skillsContextText)
    } else if (session.lastUserMessageNode('skills-context') !== undefined) {
      ensureContextMessage('skills-context', NO_SKILLS_CONTEXT)
    }
  }

  record('turn/start', { turn })
  const assembly = options.prompt.assemble(options.promptContext)
  if (session.systemText() !== assembly.text) {
    const data = {
      text: assembly.text,
      sections: assembly.sections.map((section) => ({
        name: section.name,
        order: section.order,
        chars: section.chars,
        text: section.text,
      })),
    }
    const previousSystem = session.lastSystemNode()
    if (previousSystem === undefined) {
      record('system/message', data)
    } else {
      session.append('system/message', data, {
        surfaceOp: { op: 'replace', startSeq: previousSystem, endSeq: previousSystem },
        sourceEventSeqs: [previousSystem],
      })
    }
  }
  const requestHeader: RequestHeaderSnapshot = {
    provider: options.requestMeta?.provider ?? requestIdentity(options.promptContext.model).provider,
    model: options.requestMeta?.model ?? requestIdentity(options.promptContext.model).model,
    tools: specs,
    ...(options.requestMeta?.temperature === undefined
      ? {}
      : {
          config: {
            temperature: options.requestMeta.temperature,
            ...(options.requestMeta.maxOutputTokens === undefined
              ? {}
              : { maxOutputTokens: options.requestMeta.maxOutputTokens }),
            streaming: options.requestMeta.streaming === true && hooks.onAssistantDelta !== undefined,
          },
        }),
  }
  const previousHeaderEvent = lastRequestHeaderEvent(session)
  let headerSeq = previousHeaderEvent?.seq
  if (previousHeaderEvent === undefined || JSON.stringify(previousHeaderEvent.data.header) !== JSON.stringify(requestHeader)) {
    headerSeq = record('request/header', {
      header: requestHeader,
      reason: previousHeaderEvent === undefined ? 'initial' : 'change',
    }).seq
  }
  if (headerSeq === undefined) throw new HarnessError('CONFIG_INVALID', '模型请求缺少请求头快照')
  record('user/message', {
    text: options.task,
    source: options.taskSource ?? 'user',
    ...(options.taskImages === undefined || options.taskImages.length === 0
      ? {}
      : { images: options.taskImages }),
  })

  let step = 0
  let stepOpen = false
  const startedAt = Date.now()

  try {
    for (step = 1; step <= options.maxSteps; step += 1) {
      if (aborted()) {
        const reason: TurnEndReason = { kind: 'aborted', reason: 'user' }
        record('turn/end', { turn, reason })
        return { turn, answer: '', steps: step - 1, ended: reason, usage }
      }
      hooks.beforeStep?.(turn, step)
      hooks.onStep?.(turn, step)
      record('step/start', { turn, step })
      stepOpen = true

      // ① 收割通知：后台任务/子代理结算后，下一条用户可见消息就是它。
      for (const text of options.drainNotices?.() ?? []) {
        record('user/message', { text, source: 'job-notice' })
      }

      // ② 运行事实、项目说明、技能目录作为稳定上下文只在变化时追加；时间采样单独按刷新间隔注入，
      // 避免每步都写一条历史。前缀缓存按消息顺序匹配：都只追加、不改写旧消息。
      injectStableContexts()
      const timeText = timeContext.render({ turn, step })
      if (timeText !== undefined) {
        record('user/message', { text: timeText, source: 'time-context' })
      }

      // ③ 上下文预算：在请求之前压，而不是等 400 回来。
      if (options.compaction !== null) {
        const compacted = await compactIfNeeded(session, options.compaction)
        if (compacted !== null) hooks.onCompaction?.(compacted)
      }
      // 压缩可能遮蔽刚追加的稳定上下文；在请求前补回最近一份（与 DSH 的 required context 行为一致）。
      injectStableContexts()

      const finalization = step === options.maxSteps
      if (finalization) {
        // 保持 tools 声明不变，让最终收尾仍能命中历史前缀缓存；
        // 只靠提示词约束，并忽略模型仍返回的工具调用。
        record('user/message', { text: FINALIZATION_NOTE(options.maxSteps), source: 'finalization' })
      }

      // ④ 调模型（流式增量是瞬态的，不进日志）。
      const messages = session.deriveMessages()
      record('request', {
        requestId: `r-${turn}-${step}`,
        turn,
        step,
        kind: 'chat',
        headerSeq,
      })
      const response = await options.adapter.call(
        { messages, tools: specs },
        {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(hooks.onAssistantDelta === undefined ? {} : { onTextDelta: hooks.onAssistantDelta }),
        ...(hooks.onReasoningDelta === undefined ? {} : { onReasoningDelta: hooks.onReasoningDelta }),
        ...(hooks.onStreamReset === undefined ? {} : { onStreamReset: hooks.onStreamReset }),
        },
      )

      if (response.usage !== undefined) {
        usage.input += response.usage.input
        usage.output += response.usage.output
        if (response.usage.cacheHitTokens !== undefined) {
          usage.cacheHitTokens = (usage.cacheHitTokens ?? 0) + response.usage.cacheHitTokens
        }
        if (response.usage.cacheMissTokens !== undefined) {
          usage.cacheMissTokens = (usage.cacheMissTokens ?? 0) + response.usage.cacheMissTokens
        }
        if (response.usage.estimated === true) usage.estimated = true
      } else {
        usage.input += estimateMessagesTokens(messages)
        usage.output += response.text.length === 0 ? 0 : Math.ceil(response.text.length / 4)
        usage.estimated = true
      }

      const answer = finalization
        ? (response.text.trim() === '' ? FINALIZATION_FALLBACK(options.maxSteps) : response.text)
        : response.text
      const assistantToolCalls = finalization ? [] : response.toolCalls
      record('assistant/message', {
        text: answer,
        ...(response.reasoning === undefined || response.reasoning === ''
          ? {}
          : { reasoning: response.reasoning }),
        toolCalls: assistantToolCalls,
        ...(response.usage === undefined ? {} : { usage: response.usage }),
        ...(response.model === undefined ? {} : { model: response.model }),
      })

      if (finalization) {
        record('step/end', { turn, step })
        stepOpen = false
        const reason: TurnEndReason = { kind: 'max-steps' }
        record('turn/end', { turn, reason })
        return { turn, answer, steps: step, ended: reason, usage }
      }

      if (response.toolCalls.length === 0) {
        record('step/end', { turn, step })
        stepOpen = false
        const reason: TurnEndReason = { kind: 'completed' }
        record('turn/end', { turn, reason })
        return { turn, answer: response.text, steps: step, ended: reason, usage }
      }

      // ⑤ 先给整批调用记 tool/call（执行前记录，日志顺序稳定）。
      for (const call of response.toolCalls) {
        record('tool/call', { turn, step, callId: call.id, name: call.name, args: JSON.stringify(call.args) })
        hooks.onToolCall?.(call, turn, step)
      }

      // ⑥ 分组：连续的并发安全调用一组，独占调用自成一组。
      const safe = response.toolCalls.map((call) => {
        const tool = options.tools.find((candidate) => candidate.name === call.name)
        return tool?.isConcurrencySafe?.(call.args) === true
      })
      const groups = planGroups(safe, limit)

      // ⑦ 按组执行；结果按调用顺序落账。
      const todoVersionBefore = options.toolContext.todos.version
      const outcomes = await runGroups(groups, response.toolCalls.length, async (index) => {
        const call = response.toolCalls[index]
        if (call === undefined) throw new Error(`内部错误：缺少调用 ${index}`)
        return await options.pipeline.execute({
          call,
          tools: options.tools,
          cwd: options.cwd,
          sessionId: session.id,
          turn,
          step,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          run: async (args, exec, signal) => {
            const tool = options.tools.find((candidate) => candidate.name === exec.tool.name)
            if (tool === undefined) throw new HarnessError('TOOL_FAILED', `未知工具: ${exec.tool.name}`)
            return await tool.execute(args, {
              ...options.toolContext,
              cwd: options.cwd,
              sessionId: session.id,
              mode: options.sandbox,
              observations: options.observations,
              signal,
              callId: exec.call.id,
            })
          },
        })
      })

      const repeatReminders: string[] = []
      for (const [index, call] of response.toolCalls.entries()) {
        const outcome = outcomes[index]
        if (outcome === undefined) continue
        record('tool/result', {
          turn,
          step,
          callId: call.id,
          name: call.name,
          content: outcome.content,
          isError: outcome.isError,
          ...(outcome.metadata === undefined ? {} : { metadata: outcome.metadata }),
          ...(outcome.images === undefined || outcome.images.length === 0
            ? {}
            : { images: outcome.images }),
          ...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
        })
        hooks.onToolResult?.(call, outcome, turn, step)
        const key = `${call.name}\u0000${canonicalJson(call.args)}`
        if (key === repeatKey) repeatCount += 1
        else {
          repeatKey = key
          repeatCount = 1
        }
        if (repeatThresholds.has(repeatCount)) {
          repeatReminders.push(repeatToolReminder(call.name, repeatCount, outcome, call.args))
        }
      }

      for (const reminder of repeatReminders) {
        record('user/message', { text: reminder, source: 'repeat-tool-reminder' })
      }

      // ⑧ 计划变化 → 一条 log-only 事件（UI 显示进度，审计可对照）。
      if (options.toolContext.todos.version !== todoVersionBefore) {
        record('todo/updated', { todos: options.toolContext.todos.list() })
      }

      record('step/end', { turn, step })
      stepOpen = false

      if (aborted()) {
        const reason: TurnEndReason = { kind: 'aborted', reason: 'user' }
        record('turn/end', { turn, reason })
        return { turn, answer: '', steps: step, ended: reason, usage }
      }
    }

    const reason: TurnEndReason = { kind: 'max-steps' }
    record('turn/end', { turn, reason })
    return {
      turn,
      answer: FINALIZATION_FALLBACK(options.maxSteps),
      steps: options.maxSteps,
      ended: reason,
      usage,
    }
  } catch (error) {
    if (stepOpen) record('step/end', { turn, step })
    if (error instanceof HarnessError && error.code === 'LLM_ABORTED') {
      const reason: TurnEndReason = { kind: 'aborted', reason: 'user' }
      record('turn/end', { turn, reason })
      return { turn, answer: '', steps: step, ended: reason, usage }
    }
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof HarnessError ? error.code : undefined
    const reason: TurnEndReason = { kind: 'error', message, ...(code === undefined ? {} : { code }) }
    record('turn/end', { turn, reason })
    throw error
  } finally {
    options.toolContext.logger.debug('turn finished', {
      turn,
      step,
      elapsedMs: Date.now() - startedAt,
      usage,
    })
  }
}

function requestIdentity(model: string): { provider: string; model: string } {
  const separator = model.indexOf(':')
  if (separator <= 0) return { provider: '', model }
  return { provider: model.slice(0, separator), model: model.slice(separator + 1) }
}

/** 取上次时间采样时间；旧日志没有采样事件时退回最后一条事件时间。 */
function lastTimeSampleAt(session: SessionLog): number | undefined {
  for (let index = session.events.length - 1; index >= 0; index -= 1) {
    const event = session.events[index]
    if (event?.type === 'user/message' && event.data.source === 'time-context') return event.time
  }
  return session.events.at(-1)?.time
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

function repeatToolReminder(
  name: string,
  count: number,
  outcome: ToolOutcome,
  args: Record<string, unknown>,
): string {
  const result = outcome.error?.code ?? (outcome.isError ? 'tool failure' : 'tool result')
  const resultText = outcome.content.replace(/\s+/g, ' ').trim()
  const detail = outcome.isError && resultText !== ''
    ? `${result}：${resultText.length > 180 ? `${resultText.slice(0, 180)}…` : resultText}`
    : result
  const argsPreview = JSON.stringify(args)
  const preview = argsPreview.length > 240 ? `${argsPreview.slice(0, 240)}…` : argsPreview
  return (
    `[重复调用提醒] 已连续第 ${count} 次以相同参数调用 ${name}（上次结果：${detail}）。` +
    '请先检查上一次结果；如果工具名不存在、参数/权限错误或没有进展，不要继续原样重复，' +
    `改用正确的工具名、调整参数或直接说明阻塞。参数：${preview}`
  )
}

function lastRequestHeaderEvent(session: SessionLog): Extract<SessionEvent, { type: 'request/header' }> | undefined {
  for (let index = session.events.length - 1; index >= 0; index -= 1) {
    const event = session.events[index]
    if (event?.type === 'request/header') return event
  }
  return undefined
}
