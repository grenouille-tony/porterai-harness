/**
 * PorterAI Harness · 轨迹（只读投影）
 *
 * 与聊天投影不同：这里读取原始事件日志，保留 system prompt 版本、上下文注入/替换、
 * 思考、工具调用与结果、压缩边界。它不改变模型输入，也不依赖客户端已经加载了哪些行。
 */

import type { PromptSectionSnapshot, SessionEvent } from './events.js'
import type { SessionLog } from './session.js'
import type { TokenUsage, ToolSpec } from './types.js'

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
 */
export function projectTrajectory(session: SessionLog): TrajectoryView {
  const items: TrajectoryItem[] = []
  const toolIndex = new Map<string, number>()
  const replacedBy = new Map<number, number>()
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
  let lastPrompt: TrajectoryPromptItem | undefined
  let pending: PendingPrompt | undefined

  const flushPrompt = (): void => {
    if (pending === undefined) return
    const change: PromptChangeKind = lastPrompt === undefined
      ? 'initial'
      : pending.system && pending.tools
        ? 'system-and-tools'
        : pending.system
          ? 'system'
          : 'tools'
    const item: TrajectoryPromptItem = {
      kind: 'prompt',
      seq: pending.seq,
      time: pending.time,
      turn: pending.turn,
      step: pending.step,
      change,
      system: currentSystem?.text ?? null,
      ...(currentSystem?.sections === undefined ? {} : { sections: currentSystem.sections }),
      ...(currentTools === undefined ? {} : { tools: currentTools }),
      toolsRecorded,
    }
    items.push(item)
    lastPrompt = item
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
        items.push({
          kind: 'request',
          seq: event.seq,
          time: event.time,
          turn: event.data.turn,
          step: event.data.step,
          requestId: event.data.requestId,
          headerSeq: event.data.headerSeq,
        })
        break
      }
      case 'user/message': {
        flushPrompt()
        const source = event.data.source
        if (source === 'compact-checkpoint') break
        if (source === 'user') {
          items.push({ kind: 'user', seq: event.seq, time: event.time, turn, step, text: event.data.text })
        } else {
          const replaced = replacedBy.get(event.seq)
          items.push({
            kind: 'context',
            seq: event.seq,
            time: event.time,
            turn,
            step,
            source,
            text: event.data.text,
            active: replaced === undefined,
            ...(replaced === undefined ? {} : { replacedBy: replaced }),
          })
        }
        break
      }
      case 'assistant/message': {
        flushPrompt()
        const reasoning = event.data.reasoning?.trim() ?? ''
        if (event.data.text.trim() !== '' || reasoning !== '') {
          items.push({
            kind: 'assistant',
            seq: event.seq,
            time: event.time,
            turn,
            step,
            text: event.data.text,
            ...(reasoning === '' ? {} : { reasoning }),
            ...(event.data.model === undefined ? {} : { model: event.data.model }),
            ...(event.data.usage === undefined ? {} : { usage: event.data.usage }),
          })
        }
        break
      }
      case 'tool/call': {
        flushPrompt()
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
        toolIndex.set(event.data.callId, items.length)
        items.push(item)
        break
      }
      case 'tool/result': {
        const index = toolIndex.get(event.data.callId)
        const existing = index === undefined ? undefined : items[index]
        if (existing?.kind === 'tool') {
          existing.status = event.data.isError ? 'error' : 'ok'
          existing.result = event.data.content
          if (event.data.metadata !== undefined) existing.metadata = event.data.metadata
          existing.time = event.time
          if (event.data.durationMs !== undefined) existing.durationMs = event.data.durationMs
          if (event.data.error !== undefined) existing.errorCode = event.data.error.code
        } else {
          items.push({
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
            ...(event.data.durationMs === undefined ? {} : { durationMs: event.data.durationMs }),
            ...(event.data.error === undefined ? {} : { errorCode: event.data.error.code }),
          })
        }
        break
      }
      case 'compaction/summary': {
        flushPrompt()
        items.push({
          kind: 'compaction',
          seq: event.seq,
          time: event.time,
          turn,
          step,
          summary: event.data.summary,
          shadowed: event.data.shadowedSeqs.length,
        })
        break
      }
      case 'compaction/end': {
        if (event.data.error !== undefined) {
          flushPrompt()
          items.push({
            kind: 'notice',
            seq: event.seq,
            time: event.time,
            turn,
            step,
            source: 'compaction-error',
            text: `压缩失败：${event.data.error}`,
          })
        }
        break
      }
      default:
        break
    }
  }
  flushPrompt()
  return { items }
}
