/**
 * PorterAI Harness · 投影（projection）
 *
 * 核心约定：**UI 只读投影，不读原始事件，更不读循环内部状态。**
 * 好处：同一份投影能被终端、Web、测试共用；事件格式变了只改投影，不改消费者。
 *
 * 投影是纯函数：同一份日志永远得到同一个视图——UI bug 可以拿日志复现，
 * 也可以用固定日志做快照测试。
 */

import type { TodoItem } from './events.js'
import type { SessionLog } from './session.js'
import { estimateMessagesTokens } from './tokens.js'
import type { ImagePart, TokenUsage, WorkspaceChangedFile } from './types.js'

export type ViewItem =
  | {
      kind: 'message'
      seq: number
      role: 'user' | 'assistant'
      text: string
      /** 模型思考内容（模型支持时）；只在 UI 展示，不作为后续模型输入 */
      reasoning?: string
      images?: ImagePart[]
      /** 用户消息所在轮次与问答耗时（用于快捷导航与计时显示） */
      turn?: number
      startedAt?: number
      endedAt?: number
      durationMs?: number
      at: number
    }
  | {
      kind: 'tool'
      seq: number
      callId: string
      name: string
      /** 参数的 JSON 文本（已截断；解析失败时给原文） */
      args: string
      result: string
      isError: boolean
      metadata?: Record<string, unknown>
      images?: ImagePart[]
      durationMs?: number
      at: number
    }
  | {
      kind: 'notice'
      seq: number
      source: string
      text: string
      at: number
    }
  | {
      kind: 'compaction'
      seq: number
      shadowed: number
      summary: string
      at: number
    }
  | {
      kind: 'changes'
      seq: number
      turn: number
      files: WorkspaceChangedFile[]
      total: number
      truncated?: boolean
      at: number
    }

export interface ViewStatus {
  state: 'idle' | 'running' | 'ended'
  turn: number | null
  step: number | null
  endedWith?: string
  error?: string
}

export interface ContextUsage {
  /** 最近一次模型请求的输入 token（没有 usage 时按当前消息估算） */
  usedTokens: number
  /** 上下文窗口预算（与压缩使用的 maxTokens 一致） */
  maxTokens: number
  /** 已用百分比（0–100） */
  percent: number
  estimated?: boolean
}

export interface ViewModel {
  session: {
    id: string
    title: string
    cwd: string
    createdAt: number
    updatedAt: number
    model?: string
  }
  items: ViewItem[]
  status: ViewStatus
  counts: {
    events: number
    nodes: number
    messages: number
    compactions: number
    toolCalls: number
    toolErrors: number
  }
  usage: TokenUsage
  context: ContextUsage
  todos: TodoItem[]
}

export interface ProjectMeta {
  createdAt?: number
  cwd?: string
  model?: string
  /** 上下文窗口预算；Web 服务用配置的 compaction.contextWindowTokens / maxContextTokens */
  contextWindowTokens?: number
}

const RESULT_PREVIEW_LIMIT = 50_000
const ARGS_LIMIT = 4_000
const SUMMARY_LIMIT = 800
const REASONING_PREVIEW_LIMIT = 50_000

export function project(session: SessionLog, meta: ProjectMeta = {}): ViewModel {
  const items: ViewItem[] = []
  let state: ViewStatus['state'] = 'idle'
  let turn: number | null = null
  let step: number | null = null
  let endedWith: string | undefined
  let error: string | undefined

  // 所有 tool/call 事件（含已被压缩遮蔽的），用来给结果卡片补参数与耗时。
  const calls = new Map<string, { name: string; args: string; at: number }>()
  for (const event of session.events) {
    if (event.type === 'tool/call') {
      calls.set(event.data.callId, { name: event.data.name, args: event.data.args, at: event.time })
    }
  }
  const turnBySeq = new Map<number, number>()
  const turnEndByTurn = new Map<number, number>()
  let activeTurn: number | null = null
  for (const event of session.events) {
    if (event.type === 'turn/start') activeTurn = event.data.turn
    if (activeTurn !== null) turnBySeq.set(event.seq, activeTurn)
    if (event.type === 'turn/end') {
      if (activeTurn !== null) turnEndByTurn.set(activeTurn, event.time)
      activeTurn = null
    }
  }

  for (const seq of session.surfaceNodes()) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    switch (event.type) {
      case 'system/message':
        break
      case 'user/message': {
        if (event.data.source === 'user') {
          const userTurn = turnBySeq.get(seq)
          const endedAt = userTurn === undefined ? undefined : turnEndByTurn.get(userTurn)
          items.push({
            kind: 'message',
            seq,
            role: 'user',
            text: event.data.text,
            ...(event.data.images === undefined || event.data.images.length === 0
              ? {}
              : { images: event.data.images }),
            ...(userTurn === undefined ? {} : { turn: userTurn }),
            startedAt: event.time,
            ...(endedAt === undefined
              ? {}
              : { endedAt, durationMs: Math.max(0, endedAt - event.time) }),
            at: event.time,
          })
          break
        }
        if (event.data.source === 'compact-checkpoint') {
          const summary = findCompactionSummary(session, seq)
          items.push({
            kind: 'compaction',
            seq,
            shadowed: summary?.shadowedSeqs.length ?? 0,
            summary: truncate(summary?.summary ?? event.data.text, SUMMARY_LIMIT),
            at: event.time,
          })
          break
        }
        // 运行时/时间/项目说明/技能上下文是给模型的快照，聊天流里不展示（放在"详情"里）。
        if (
          event.data.source === 'runtime-context'
          || event.data.source === 'time-context'
          || event.data.source === 'instructions-context'
          || event.data.source === 'skills-context'
        ) break
        items.push({
          kind: 'notice',
          seq,
          source: event.data.source,
          text: event.data.text,
          at: event.time,
        })
        break
      }
      case 'assistant/message': {
        const reasoning = event.data.reasoning?.trim() ?? ''
        if (event.data.text.trim() !== '' || reasoning !== '') {
          items.push({
            kind: 'message',
            seq,
            role: 'assistant',
            text: event.data.text,
            ...(reasoning === '' ? {} : { reasoning: truncate(reasoning, REASONING_PREVIEW_LIMIT) }),
            at: event.time,
          })
        }
        break
      }
      case 'tool/result': {
        const call = calls.get(event.data.callId)
        items.push({
          kind: 'tool',
          seq,
          callId: event.data.callId,
          name: event.data.name,
          args: truncate(call?.args ?? '', ARGS_LIMIT),
          result: truncate(event.data.content, RESULT_PREVIEW_LIMIT),
          isError: event.data.isError,
          ...(event.data.metadata === undefined ? {} : { metadata: event.data.metadata }),
          ...(event.data.images === undefined || event.data.images.length === 0
            ? {}
            : { images: event.data.images }),
          ...(event.data.durationMs === undefined ? {} : { durationMs: event.data.durationMs }),
          at: event.time,
        })
        break
      }
      default:
        break
    }
  }

  // workspace/changes 是 log-only 事件，不进入 surface；插到对应 turn 的末尾。
  for (const event of session.events) {
    if (event.type !== 'workspace/changes' || event.data.files.length === 0) continue
    const item: ViewItem = {
      kind: 'changes',
      seq: event.seq,
      turn: event.data.turn,
      files: event.data.files,
      total: event.data.total,
      ...(event.data.truncated === true ? { truncated: true } : {}),
      at: event.time,
    }
    let insertAt = items.length
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const candidate = items[index]
      if (candidate === undefined) continue
      if (
        turnBySeq.get(candidate.seq) === event.data.turn
        || (candidate.kind === 'changes' && candidate.turn === event.data.turn)
      ) {
        insertAt = index + 1
        break
      }
    }
    items.splice(insertAt, 0, item)
  }

  for (const event of session.events) {
    switch (event.type) {
      case 'turn/start':
        state = 'running'
        turn = event.data.turn
        step = 0
        endedWith = undefined
        error = undefined
        break
      case 'step/start':
        step = event.data.step
        break
      case 'turn/end':
        state = 'ended'
        endedWith = event.data.reason.kind
        if (event.data.reason.kind === 'error') error = event.data.reason.message
        break
      default:
        break
    }
  }

  const stats = session.stats()
  const last = session.events.at(-1)
  return {
    session: {
      id: session.id,
      title: session.title(),
      cwd: meta.cwd ?? '',
      createdAt: meta.createdAt ?? (session.events[0]?.time ?? Date.now()),
      updatedAt: last?.time ?? Date.now(),
      ...(meta.model === undefined ? {} : { model: meta.model }),
    },
    items,
    status: { state, turn, step, ...(endedWith === undefined ? {} : { endedWith }), ...(error === undefined ? {} : { error }) },
    counts: {
      events: stats.events,
      nodes: stats.nodes,
      messages: stats.messages,
      compactions: stats.compactions,
      toolCalls: stats.toolCalls,
      toolErrors: stats.toolErrors,
    },
    usage: stats.usage,
    context: contextUsage(session, meta.contextWindowTokens ?? 0),
    todos: session.todos(),
  }
}

function contextUsage(session: SessionLog, maxTokens: number): ContextUsage {
  let usedTokens: number | undefined
  let estimated = false
  for (let index = session.events.length - 1; index >= 0; index -= 1) {
    const event = session.events[index]
    if (event?.type === 'assistant/message' && event.data.usage !== undefined) {
      usedTokens = event.data.usage.input
      estimated = event.data.usage.estimated === true
      break
    }
  }
  if (usedTokens === undefined) {
    usedTokens = estimateMessagesTokens(session.deriveMessages())
    estimated = true
  }
  const budget = maxTokens > 0 ? maxTokens : 0
  const percent = budget > 0 ? Math.min(100, (usedTokens / budget) * 100) : 0
  return {
    usedTokens,
    maxTokens: budget,
    percent,
    ...(estimated ? { estimated: true } : {}),
  }
}

function findCompactionSummary(
  session: SessionLog,
  checkpointSeq: number,
): { summary: string; shadowedSeqs: number[] } | undefined {
  for (let index = checkpointSeq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index)
    if (event?.type === 'compaction/summary') {
      return { summary: event.data.summary, shadowedSeqs: event.data.shadowedSeqs }
    }
  }
  return undefined
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…（已截断，完整内容见会话日志）` : text
}
