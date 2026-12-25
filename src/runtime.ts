/**
 * PorterAI Harness · 会话运行时
 *
 * 一个 SessionRuntime = 一个会话 + 一整套"这一轮能用的东西"：
 * 适配器、注册表（基础能力 + 本会话的多智能体工具）、流水线、提示词、观测、计划板、
 * 后台任务、子代理。它把 app（全局能力）和 session（一次对话）接在一起。
 *
 * CLI / Web / Daemon 都只依赖这个类，所以三条产品线跑的是**同一套循环**。
 */

import { HarnessError } from './core/errors.js'
import { SessionLog } from './core/session.js'
import type { SessionFile } from './core/persistence.js'
import type { MessageSource, SessionEvent } from './core/events.js'
import {
  collectToolPromptSections,
  PromptAssembler,
  defaultSections,
  loadInstructions,
  type Assembly,
  type PromptContext,
} from './core/prompt.js'
import { RuntimeContext, TimeContext } from './core/context.js'
import { Observations } from './security/observation.js'
import { TodoBoard } from './core/todo.js'
import { ToolPipeline, type Phase, type ToolExecution } from './core/pipeline.js'
import { compactIfNeeded, templateSummarizer, type CompactionOptions, type CompactionRecord } from './core/compaction.js'
import { runTurn, type LoopHooks, type TurnResult } from './core/loop.js'
import { Logger } from './core/logger.js'
import type { ImagePart, Message, QuestionItem } from './core/types.js'
import type { WorkspaceTurnStart } from './core/workspace-changes.js'
import type { QuestionOutcome } from './interaction/questions.js'
import type { GoalHandle, ToolDefinition } from './tools/types.js'
import type { ToolRegistry } from './ext/registry.js'
import { JobRegistry } from './multi/jobs.js'
import { SubagentRegistry, type SubagentRunResult } from './multi/subagent.js'
import { createMultiTools, MULTI_AGENT_TOOL_NAMES } from './multi/tools.js'
import { updateGoalTool } from './longrun/tools.js'
import type { PorterAI } from './app.js'

export interface RunOptions {
  hooks?: LoopHooks
  /** 覆盖最大步数（子代理会用更小的值） */
  maxSteps?: number
  taskSource?: MessageSource
  /** 用户随消息附带的图片（Web 粘贴/CLI 等） */
  images?: ImagePart[]
  /** 流水线 trace（--verbose） */
  onPhase?: (phase: Phase, exec: ToolExecution, detail?: string) => void
}

export interface RuntimeOptions {
  depth?: number
  parentSessionId?: string
  /** fork 时由 app 注入的 seed（这里只用于类型） */
  forkFrom?: { events: readonly SessionEvent[] }
  id?: string
}

export class SessionRuntime {
  readonly id: string
  readonly session: SessionLog
  readonly file: SessionFile
  readonly depth: number
  readonly parentSessionId?: string
  readonly registry: ToolRegistry
  readonly observations = new Observations()
  readonly todos = new TodoBoard()
  readonly jobs?: JobRegistry
  readonly subagents?: SubagentRegistry

  private readonly app: PorterAI
  private readonly prompt: PromptAssembler
  private readonly runtimeContext = new RuntimeContext()
  private readonly timeContext = new TimeContext()
  private readonly logger: Logger
  private goal?: GoalHandle
  private goalDisposer?: () => void
  private controller?: AbortController
  private running = false
  private closed = false

  constructor(app: PorterAI, file: SessionFile, session: SessionLog, options: RuntimeOptions = {}) {
    this.app = app
    this.file = file
    this.session = session
    this.id = session.id
    this.depth = options.depth ?? 0
    if (options.parentSessionId !== undefined) this.parentSessionId = options.parentSessionId
    this.logger = app.logger.child(`session:${session.id.slice(-8)}`)
    this.registry = app.baseRegistry.clone()
    this.prompt = new PromptAssembler([...defaultSections(), ...app.promptSections])

    if (this.depth === 0 && app.config.multiAgent.enabled) {
      this.jobs = new JobRegistry(app.logger)
      this.subagents = new SubagentRegistry({
        runner: async (request) => await this.runSubagent(request.task, request.fork),
        logger: app.logger,
        maxConcurrent: app.config.multiAgent.maxConcurrent,
        parentSessionId: this.id,
      })
      for (const tool of createMultiTools({
        jobs: this.jobs,
        subagents: this.subagents,
        depth: this.depth,
        maxDepth: app.config.multiAgent.maxDepth,
      })) {
        if (!this.registry.has(tool.name)) this.registry.register({ tool, source: 'multi' })
      }
    }

    // 目标工具只在目标驱动时注册，避免普通会话看到"不属于它的能力"。
  }

  get isRunning(): boolean {
    return this.running
  }

  setGoal(goal: GoalHandle | undefined): void {
    this.goal = goal
    if (goal === undefined) {
      this.goalDisposer?.()
      this.goalDisposer = undefined
      return
    }
    if (!this.registry.has(updateGoalTool.name)) {
      this.goalDisposer = this.registry.register({ tool: updateGoalTool, source: 'builtin', origin: 'longrun' })
    }
  }

  /** 当前会发给模型的系统提示词（`porterai prompt <id>` 用）。 */
  promptAssembly(): Assembly {
    return this.prompt.assemble(this.promptContext())
  }

  promptContext(): PromptContext {
    return {
      workspace: this.app.config.workspace,
      sandbox: this.app.config.sandbox,
      approval: this.app.config.approval,
      model: `${this.app.config.provider}:${this.app.config.model}`,
      platform: `${process.platform} ${process.arch} · node ${process.version}`,
      tools: this.registry.names(),
      plugins: this.app.plugins.map((plugin) => plugin.name),
      skills: this.app.skills.map((skill) => ({ name: skill.name, description: skill.description })),
      instructions: loadInstructions(this.app.config.workspace, this.app.config.instructions),
      toolSections: collectToolPromptSections(this.registry.tools()),
    }
  }

  /** 当前进程可能注册给模型的工具名全集；用于校验配置的 toolOrder。 */
  private knownToolNames(): ReadonlySet<string> {
    const names = new Set(this.app.baseRegistry.names())
    if (this.app.config.multiAgent.enabled) {
      for (const name of MULTI_AGENT_TOOL_NAMES) names.add(name)
    }
    names.add(updateGoalTool.name)
    return names
  }

  async run(task: string, options: RunOptions = {}): Promise<TurnResult> {
    if (this.closed) throw new HarnessError('CONFIG_INVALID', `会话 ${this.id} 已关闭`)
    if (this.running) {
      throw new HarnessError('SESSION_BUSY', `会话 ${this.id} 正在运行，请等它结束或先取消。`)
    }
    this.running = true
    const controller = new AbortController()
    this.controller = controller
    const turn = this.session.nextTurn()
    let changeStart: WorkspaceTurnStart | undefined
    try {
      if (this.depth === 0) {
        changeStart = await this.app.workspaceChanges.beginTurn(this.id, turn)
      }
      const result = await runTurn({
        adapter: this.app.createAdapter(),
        tools: this.registry.tools(),
        session: this.session,
        pipeline: this.buildPipeline(options),
        sandbox: this.app.config.sandbox,
        observations: this.observations,
        prompt: this.prompt,
        promptContext: this.promptContext(),
        runtime: this.runtimeContext,
        timeContext: this.timeContext,
        ...(this.app.config.toolOrder === undefined ? {} : { toolOrder: this.app.config.toolOrder }),
        knownToolNames: [...this.knownToolNames()],
        compaction: this.buildCompaction(controller.signal),
        cwd: this.app.config.workspace,
        task,
        maxSteps: options.maxSteps ?? this.app.config.maxSteps,
        toolContext: this.buildToolContext(controller.signal, task),
        maxParallelToolCalls: this.app.config.maxParallelToolCalls,
        drainNotices: () => this.drainNotices(),
        signal: controller.signal,
        hooks: options.hooks ?? {},
        requestMeta: {
          provider: this.app.config.provider,
          model: this.app.config.model,
          temperature: this.app.config.temperature,
          ...(this.app.config.maxOutputTokens === undefined ? {} : { maxOutputTokens: this.app.config.maxOutputTokens }),
          streaming: this.app.config.streaming,
        },
        ...(options.taskSource === undefined ? {} : { taskSource: options.taskSource }),
        ...(options.images === undefined || options.images.length === 0
          ? {}
          : { taskImages: options.images }),
      })
      // 每轮结束增量索引，避免"刚说过就搜不到"。
      if (this.app.memory !== undefined) {
        try {
          this.app.memory.indexSession(this.session)
        } catch (error) {
          this.logger.warn('memory index failed', { error: String(error) })
        }
      }
      return result
    } finally {
      if (changeStart !== undefined) {
        try {
          const summary = await this.app.workspaceChanges.finishTurn(changeStart)
          const started = this.session.events.some(
            (event) => event.type === 'turn/start' && event.data.turn === turn,
          )
          if (summary !== undefined && summary.files.length > 0 && started) {
            this.session.append('workspace/changes', summary)
          }
        } catch (error) {
          this.logger.warn('workspace changes record failed', { turn, error: String(error) })
        }
      }
      this.running = false
      this.controller = undefined
    }
  }

  cancel(): boolean {
    if (this.controller === undefined) return false
    this.controller.abort()
    this.subagents?.close()
    return true
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.cancel()
    this.jobs?.close()
    this.subagents?.close()
    try {
      this.file.close()
    } catch (error) {
      this.logger.warn('session file close failed', { error: String(error) })
    }
  }

  /* ───────────────────────────── 内部装配 ───────────────────────────── */

  private buildPipeline(options: RunOptions): ToolPipeline {
    const approve = this.makeApprover()
    return new ToolPipeline({
      pre: this.app.preHooks,
      post: this.app.postHooks,
      timeoutMs: this.app.config.toolTimeoutMs,
      ...(approve === undefined ? {} : { approve }),
      ...(options.onPhase === undefined ? {} : { onPhase: options.onPhase }),
    })
  }

  /** ask → 审批通道。没有通道 / approval=off 时返回 undefined（流水线 fail-closed）。 */
  private makeApprover(): ((exec: ToolExecution, request: { reason: string; code: string }) => Promise<boolean>) | undefined {
    if (this.app.config.approval === 'off') return undefined
    const broker = this.app.approvalBroker
    if (!broker.hasChannel) return undefined
    return async (exec, request) => {
      const handle = broker.request({
        sessionId: this.id,
        callId: exec.call.id,
        tool: exec.tool.name,
        reason: request.reason,
        code: request.code,
        args: exec.args,
      })
      this.session.append('approval/requested', {
        approvalId: handle.request.id,
        callId: exec.call.id,
        tool: exec.tool.name,
        reason: request.reason,
        code: request.code,
      })
      const decision = await handle.wait
      this.session.append('approval/decided', {
        approvalId: handle.request.id,
        approved: decision.approved,
        by: decision.by,
      })
      return decision.approved
    }
  }

  private buildCompaction(signal: AbortSignal): CompactionOptions | null {
    if (!this.app.config.compaction.enabled) return null
    const adapter = this.app.createAdapter()
    return compactOptions(this.app, signal, adapter)
  }

  private buildToolContext(signal: AbortSignal, latestUserQuestion?: string) {
    return {
      cwd: this.app.config.workspace,
      sessionId: this.id,
      mode: this.app.config.sandbox,
      observations: this.observations,
      signal,
      workspace: this.app.config.workspace,
      stateDir: this.app.config.stateDir,
      spillDir: this.app.spillDir,
      todos: this.todos,
      logger: this.logger.child('tools'),
      config: this.app.config,
      ...(this.app.memory === undefined ? {} : { memory: this.app.memory }),
      loadSkill: (name: string) => this.app.skillBody(name),
      skillNames: this.app.skills.map((skill) => skill.name),
      ...(this.goal === undefined ? {} : { goal: this.goal }),
      ...(this.app.webSearch === undefined ? {} : { webSearch: this.app.webSearch }),
      web: this.app.web,
      ...(this.jobs === undefined ? {} : { jobs: this.jobs }),
      ...(latestUserQuestion === undefined ? {} : { latestUserQuestion }),
      // 子代理不能直接问用户：不给 askUser，工具会返回 DELEGATED_CALLER。
      ...(this.depth === 0
        ? { askUser: (questions: readonly QuestionItem[], signal: AbortSignal) => this.askUser(questions, signal) }
        : {}),
    }
  }

  /** 向用户提问并等待回答：日志（question/requested、question/answered）由运行时落账。 */
  private async askUser(questions: readonly QuestionItem[], signal: AbortSignal): Promise<QuestionOutcome> {
    const broker = this.app.questionBroker
    const handle = broker.request({ sessionId: this.id, questions: [...questions] })
    this.session.append('question/requested', {
      questionId: handle.request.id,
      sessionId: this.id,
      questions: [...questions],
    })
    const onAbort = (): void => {
      broker.cancel(handle.request.id, 'aborted')
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      const outcome = await handle.wait
      this.session.append('question/answered', {
        questionId: handle.request.id,
        outcome: outcome.kind,
        ...(outcome.answers === undefined ? {} : { answers: outcome.answers }),
        ...(outcome.by === undefined ? {} : { by: outcome.by }),
      })
      return outcome
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** 收割后台任务/子代理的完成通知，下一步开头作为 job-notice 进入历史。 */
  private drainNotices(): string[] {
    const notices: string[] = []
    for (const job of this.jobs?.takeSettled() ?? []) {
      notices.push(
        `[后台任务 ${job.id} ${job.status}] ${job.label}：${truncate(job.output || job.error || '（无输出）', 1_500)}`,
      )
    }
    for (const agent of this.subagents?.takeSettled() ?? []) {
      notices.push(
        `[子代理 ${agent.name} ${agent.status}] ${truncate(agent.output || agent.error || '（无输出）', 1_500)}`,
      )
    }
    return notices
  }

  private async runSubagent(task: string, fork: boolean): Promise<SubagentRunResult> {
    const child = await this.app.createSession({
      depth: this.depth + 1,
      parentSessionId: this.id,
      ...(fork ? { forkFrom: this.session } : {}),
    })
    try {
      const result = await child.run(task, { maxSteps: Math.min(this.app.config.maxSteps, 20) })
      return {
        sessionId: child.id,
        answer: result.answer.trim() === '' ? '（子代理没有给出答复）' : result.answer,
        history: child.session.deriveMessages().length,
        ...(result.ended.kind === 'error' ? { error: result.ended.message } : {}),
      }
    } catch (error) {
      return {
        sessionId: child.id,
        answer: '',
        history: child.session.deriveMessages().length,
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      await child.close()
    }
  }
}

/** 压缩选项（模型可用时真的再调一次模型写摘要；mock/失败时降级模板）。 */
function compactOptions(
  app: PorterAI,
  signal: AbortSignal,
  adapter: ReturnType<PorterAI['createAdapter']>,
): CompactionOptions {
  return {
    maxTokens: app.config.compaction.contextWindowTokens ?? app.config.compaction.maxContextTokens,
    keepTail: app.config.compaction.keepTail,
    reserveTokens: app.config.compaction.reserveTokens,
    pruneToolResults: app.config.compaction.pruneToolResults,
    toolResultPruneThresholdChars: app.config.compaction.toolResultPruneThresholdChars,
    toolResultPruneHeadChars: app.config.compaction.toolResultPruneHeadChars,
    toolResultPruneTailChars: app.config.compaction.toolResultPruneTailChars,
    provider: app.config.provider,
    model: app.config.model,
    summarize: async (messages: readonly Message[]): Promise<string> => {
      if (adapter.id === 'mock' || adapter.id === 'scripted') return await templateSummarizer(messages)
      const flat: Message[] = [
        {
          role: 'system',
          text:
            '你是一个对话压缩器。把给定对话压成一段可继续执行任务的摘要，优先保留：' +
            '当前用户任务与约束、当前进行到的阶段、已确认的源码文件和路径、已经完成或尚未完成的修改、' +
            '失败的尝试与原因、尚未完成的下一步和验证命令。' +
            '如果输入里已有更早的摘要，要合并仍然有效的目标、文件、结论和下一步，不要丢掉。' +
            '不要编造未出现的文件或结果；不要把长期背景写成当前任务。',
        },
        ...messages.map((message) => flattenMessage(message)),
        { role: 'user', text: '请输出摘要。' },
      ]
      const response = await adapter.call({ messages: flat, tools: [] }, { signal })
      return response.text
    },
    onError: (error: unknown) => {
      app.logger.warn('compaction failed; keep history unchanged', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  }
}

function flattenMessage(message: Message): Message {
  if (message.role === 'tool') {
    return { role: 'user', text: `[工具结果${message.isError === true ? '（失败）' : ''}] ${message.text}` }
  }
  if (message.role === 'assistant') {
    const calls = message.toolCalls?.map((call) => `${call.name}(${JSON.stringify(call.args)})`).join(', ') ?? ''
    return {
      role: 'assistant',
      text: `${message.text}${calls === '' ? '' : `\n[调用过的工具] ${calls}`}`,
    }
  }
  return message
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

export type { CompactionRecord }
