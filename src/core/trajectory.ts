/**
 * PorterAI Harness · 轨迹（只读投影）
 *
 * 与聊天投影不同：这里读取原始事件日志，保留 system prompt 版本、上下文注入/替换、
 * 思考、工具调用与结果、压缩边界。它不改变模型输入，也不依赖客户端已经加载了哪些行。
 *
 * 轨迹可能很长：`projectTrajectory` 支持按 seq 窗口分页（limit / before / from），
 * 默认调用仍返回完整轨迹；HTTP 接口默认只返回最新一页，Web UI 再按需加载更早的历史。
 */

import type { PromptSectionSnapshot, SessionEvent } from './events.js'
import type { SessionLog } from './session.js'
import type { ImagePart, TokenUsage, ToolSpec } from './types.js'

export type PromptChangeKind = 'initial' | 'system' | 'tools' | 'system-and-tools'

export interface TrajectoryPromptItem {
  kind: 'prompt'
  seq: number
  time: number
  turn: number | null
  step: number | null
  change: PromptChangeKind
  /** 当前生效的完整 system prompt；尚未记录时为 null。 */
  system: string | null
  /** 新会话记录的分段快照；旧会话只有 system 文本，可能没有此字段。 */
  sections?: PromptSectionSnapshot[]
  /** 当前生效的完整工具定义；旧会话从未记录 header 时没有此字段。 */
  tools?: ToolSpec[]
  toolsRecorded: boolean
  /** 上一个提示词版本的 seq（用于分页未加载时定位差异基线）；初始版本没有此字段。 */
  previousSeq?: number
}

export interface TrajectoryRequestItem {
  kind: 'request'
  seq: number
  time: number
  turn: number | null
  step: number | null
  requestId: string
  headerSeq: number
}

export interface TrajectoryUserItem {
  kind: 'user'
  seq: number
  time: number
  turn: number | null
  step: number | null
  text: string
  images?: ImagePart[]
}

export interface TrajectoryContextItem {
  kind: 'context'
  seq: number
  time: number
  turn: number | null
  step: number | null
  source: string
  text: string
  /** 最终 surface 中是否仍生效。 */
  active: boolean
  replacedBy?: number
}

export interface TrajectoryAssistantItem {
  kind: 'assistant'
  seq: number
  time: number
  turn: number | null
  step: number | null
  text: string
  reasoning?: string
  model?: string
  usage?: TokenUsage
}

export interface TrajectoryToolItem {
  kind: 'tool'
  seq: number
  time: number
  turn: number | null
  step: number | null
  callId: string
  name: string
  args: string
  status: 'running' | 'ok' | 'error'
  result?: string
  metadata?: Record<string, unknown>
  images?: ImagePart[]
  durationMs?: number
  errorCode?: string
}

export interface TrajectoryCompactionItem {
  kind: 'compaction'
  seq: number
  time: number
  turn: number | null
  step: number | null
  summary: string
  shadowed: number
}

export interface TrajectoryNoticeItem {
  kind: 'notice'
  seq: number
  time: number
  turn: number | null
  step: number | null
  source: string
  text: string
}

export type TrajectoryItem =
  | TrajectoryPromptItem
  | TrajectoryRequestItem
  | TrajectoryUserItem
  | TrajectoryContextItem
  | TrajectoryAssistantItem
  | TrajectoryToolItem
  | TrajectoryCompactionItem
  | TrajectoryNoticeItem

export interface TrajectoryView {
  items: TrajectoryItem[]
  /** 返回条目之前是否还有更早的轨迹记录。 */
  hasMore: boolean
  /** 继续加载更早一页时的游标（当前页最旧条目的 seq）；只在 hasMore 为 true 时提供。 */
  nextBefore?: number
}

export interface TrajectoryWindowOptions {
  /** 只包含 seq >= from 的记录（包含端点）；用于刷新已加载的区间。 */
  from?: number
  /** 只包含 seq < before 的记录（不包含端点）；用于加载更早的一页。 */
  before?: number
  /** 最多保留窗口中最新的多少条记录；省略表示不按条数截断。 */
  limit?: number
}

interface PendingPrompt {
  seq: number
  time: number
  turn: number | null
  step: number | null
  system: boolean
  tools: boolean
}

/**
 * 从完整会话日志构建只读轨迹。结果只依赖事件，不修改 session，也不调用模型。
 * 传入 window 时只收集窗口内的条目；hasMore/nextBefore 仍按完整轨迹计算。
 */
export function projectTrajectory(
  session: SessionLog,
  options: TrajectoryWindowOptions = {},
): TrajectoryView {
  const from = options.from ?? 0
  const before = options.before ?? Number.POSITIVE_INFINITY
  const limit = options.limit
  const items: TrajectoryItem[] = []
  /** 每个 callId 在窗口内对应的 tool 条目；null 表示调用在窗口外（结果不再生成新条目）。 */
  const toolIndex = new Map<string, TrajectoryToolItem | null>()
  const replacedBy = new Map<number, number>()
  let minItemSeq: number | undefined

  const inWindow = (seq: number): boolean => seq >= from && seq < before
  const noteSeq = (seq: number): void => {
    if (minItemSeq === undefined || seq < minItemSeq) minItemSeq = seq
  }
  const pushItem = (item: TrajectoryItem): void => {
    items.push(item)
    if (limit !== undefined && items.length > limit) items.shift()
  }
  const addItem = (seq: number, create: () => TrajectoryItem): void => {
    noteSeq(seq)
    if (!inWindow(seq)) return
    pushItem(create())
  }

  for (const event of session.events) {
    const surfaceOp = event.surfaceOp
    if (surfaceOp !== undefined && surfaceOp !== 'append') {
      for (let seq = surfaceOp.startSeq; seq <= surfaceOp.endSeq; seq += 1) replacedBy.set(seq, event.seq)
    }
  }

  let turn: number | null = null
  let step: number | null = null
  let currentSystem: { text: string; sections?: PromptSectionSnapshot[] } | null = null
  let currentTools: ToolSpec[] | undefined
  let toolsRecorded = false
  let hasPrompt = false
  let lastPromptSeq: number | undefined
  let pending: PendingPrompt | undefined

  const flushPrompt = (): void => {
    if (pending === undefined) return
    const change: PromptChangeKind = !hasPrompt
      ? 'initial'
      : pending.system && pending.tools
        ? 'system-and-tools'
        : pending.system
          ? 'system'
          : 'tools'
    const seq = pending.seq
    noteSeq(seq)
    if (inWindow(seq)) {
      pushItem({
        kind: 'prompt',
        seq,
        time: pending.time,
        turn: pending.turn,
        step: pending.step,
        change,
        system: currentSystem?.text ?? null,
        ...(currentSystem?.sections === undefined ? {} : { sections: currentSystem.sections }),
        ...(currentTools === undefined ? {} : { tools: currentTools }),
        toolsRecorded,
        ...(lastPromptSeq === undefined ? {} : { previousSeq: lastPromptSeq }),
      })
    }
    hasPrompt = true
    lastPromptSeq = seq
    pending = undefined
  }

  const markPrompt = (
    event: SessionEvent,
    kind: 'system' | 'tools',
    itemTurn: number | null,
    itemStep: number | null,
  ): void => {
    if (pending === undefined) {
      pending = { seq: event.seq, time: event.time, turn: itemTurn, step: itemStep, system: false, tools: false }
    }
    pending[kind] = true
  }

  for (const event of session.events) {
    switch (event.type) {
      case 'turn/start':
        turn = event.data.turn
        step = null
        break
      case 'step/start':
        step = event.data.step
        break
      case 'system/message': {
        if (currentSystem !== null && currentSystem.text === event.data.text) break
        currentSystem = {
          text: event.data.text,
          ...(event.data.sections === undefined ? {} : { sections: event.data.sections }),
        }
        markPrompt(event, 'system', turn, step)
        break
      }
      case 'request/header': {
        const nextTools = event.data.header.tools
        const changed = !toolsRecorded || JSON.stringify(currentTools ?? []) !== JSON.stringify(nextTools)
        if (!changed) break
        currentTools = nextTools
        toolsRecorded = true
        markPrompt(event, 'tools', turn, step)
        break
      }
      case 'request': {
        flushPrompt()
        addItem(event.seq, () => ({
          kind: 'request',
          seq: event.seq,
          time: event.time,
          turn: event.data.turn,
          step: event.data.step,
          requestId: event.data.requestId,
          headerSeq: event.data.headerSeq,
        }))
        break
      }
      case 'user/message': {
        flushPrompt()
        const source = event.data.source
        if (source === 'compact-checkpoint') break
        if (source === 'user') {
          addItem(event.seq, () => ({
            kind: 'user',
            seq: event.seq,
            time: event.time,
            turn,
            step,
            text: event.data.text,
            ...(event.data.images === undefined || event.data.images.length === 0
              ? {}
              : { images: event.data.images }),
          }))
        } else {
          const replaced = replacedBy.get(event.seq)
          addItem(event.seq, () => ({
            kind: 'context',
            seq: event.seq,
            time: event.time,
            turn,
            step,
            source,
            text: event.data.text,
            active: replaced === undefined,
            ...(replaced === undefined ? {} : { replacedBy: replaced }),
          }))
        }
        break
      }
      case 'assistant/message': {
        flushPrompt()
        const reasoning = event.data.reasoning?.trim() ?? ''
        if (event.data.text.trim() !== '' || reasoning !== '') {
          addItem(event.seq, () => ({
            kind: 'assistant',
            seq: event.seq,
            time: event.time,
            turn,
            step,
            text: event.data.text,
            ...(reasoning === '' ? {} : { reasoning }),
            ...(event.data.model === undefined ? {} : { model: event.data.model }),
            ...(event.data.usage === undefined ? {} : { usage: event.data.usage }),
          }))
        }
        break
      }
      case 'tool/call': {
        flushPrompt()
        noteSeq(event.seq)
        if (!inWindow(event.seq)) {
          toolIndex.set(event.data.callId, null)
          break
        }
        const item: TrajectoryToolItem = {
          kind: 'tool',
          seq: event.seq,
          time: event.time,
          turn: event.data.turn,
          step: event.data.step,
          callId: event.data.callId,
          name: event.data.name,
          args: event.data.args,
          status: 'running',
        }
        toolIndex.set(event.data.callId, item)
        pushItem(item)
        break
      }
      case 'tool/result': {
        if (toolIndex.has(event.data.callId)) {
          const existing = toolIndex.get(event.data.callId)
          if (existing !== undefined && existing !== null) {
            existing.status = event.data.isError ? 'error' : 'ok'
            existing.result = event.data.content
            if (event.data.metadata !== undefined) existing.metadata = event.data.metadata
            if (event.data.images !== undefined) existing.images = event.data.images
            existing.time = event.time
            if (event.data.durationMs !== undefined) existing.durationMs = event.data.durationMs
            if (event.data.error !== undefined) existing.errorCode = event.data.error.code
          }
          break
        }
        addItem(event.seq, () => ({
          kind: 'tool',
          seq: event.seq,
          time: event.time,
          turn: event.data.turn,
          step: event.data.step,
          callId: event.data.callId,
          name: event.data.name,
          args: '',
          status: event.data.isError ? 'error' : 'ok',
          result: event.data.content,
          ...(event.data.metadata === undefined ? {} : { metadata: event.data.metadata }),
          ...(event.data.images === undefined || event.data.images.length === 0
            ? {}
            : { images: event.data.images }),
          ...(event.data.durationMs === undefined ? {} : { durationMs: event.data.durationMs }),
          ...(event.data.error === undefined ? {} : { errorCode: event.data.error.code }),
        }))
        break
      }
      case 'compaction/summary': {
        flushPrompt()
        addItem(event.seq, () => ({
          kind: 'compaction',
          seq: event.seq,
          time: event.time,
          turn,
          step,
          summary: event.data.summary,
          shadowed: event.data.shadowedSeqs.length,
        }))
        break
      }
      case 'compaction/end': {
        if (event.data.error !== undefined) {
          flushPrompt()
          addItem(event.seq, () => ({
            kind: 'notice',
            seq: event.seq,
            time: event.time,
            turn,
            step,
            source: 'compaction-error',
            text: `压缩失败：${event.data.error}`,
          }))
        }
        break
      }
      default:
        break
    }
  }
  flushPrompt()
  const first = items[0]
  const hasMore = first !== undefined && minItemSeq !== undefined && minItemSeq < first.seq
  return {
    items,
    hasMore,
    ...(hasMore && first !== undefined ? { nextBefore: first.seq } : {}),
  }
}
