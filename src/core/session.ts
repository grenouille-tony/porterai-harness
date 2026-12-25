/**
 * PorterAI Harness · 会话日志（带 surface）
 *
 * 与"消息数组"相比，这里多了三件事，且都是压缩/恢复/UI 的前提：
 *   1. 事件只追加，`seq` 从 0 连续递增；
 *   2. surface 是"哪些消息事件进入模型历史"的节点序列；
 *   3. `replace` 用一条新消息遮蔽一段旧节点，旧事件仍留在日志里（可审计）。
 *
 * 读代码的顺序建议：append → applySurface → deriveMessages → repair。
 */

import type { Message, MessageSource, TokenUsage } from './types.js'
import { HarnessError } from './errors.js'
import type {
  SessionEvent,
  SessionEventMap,
  SessionEventType,
  SurfaceIntent,
  SurfaceOp,
  TodoItem,
} from './events.js'
import { isSurfaceEventType } from './events.js'

export interface PendingCall {
  callId: string
  name: string
  turn: number
  step: number
  started: boolean
}

export interface OpenTail {
  turn: number
  step: number | null
  pending: PendingCall[]
}

export interface SessionStats {
  events: number
  turns: number
  steps: number
  toolCalls: number
  toolResults: number
  toolErrors: number
  messages: number
  nodes: number
  compactions: number
  shadowed: number
  usage: TokenUsage
}

const CLOSER_TEXT = {
  started:
    '这次工具调用已记录为开始，但没有记录到结果，执行结果未知。请按工具的语义判断：' +
    '只读或幂等的操作可以重试；可能产生副作用的，先核实外部状态或询问用户，不要盲目重试。',
  notStarted: '这次工具调用在记录到开始之前就中断了，结果不存在。如果仍然需要，请重试。',
} as const

export class SessionLog {
  readonly id: string
  private readonly log: SessionEvent[] = []
  /** surface：消息节点的 seq，按顺序。replace 会从这里移除被遮蔽的节点。 */
  private nodes: number[] = []
  private writeThrough?: (event: SessionEvent) => void
  private readonly listeners: Array<(event: SessionEvent) => void> = []

  constructor(id: string, seed: readonly SessionEvent[] = []) {
    this.id = id
    seed.forEach((event, index) => {
      if (event.seq !== index) {
        throw new HarnessError(
          'SESSION_CORRUPT',
          `会话 ${id} 的事件序号不连续：第 ${index} 条的 seq=${event.seq}（日志可能被截断或损坏）。`,
        )
      }
      this.log.push(event)
    })
    this.rebuildSurface()
  }

  static create(id: string): SessionLog {
    return new SessionLog(id)
  }

  /** 落盘出口（唯一）。 */
  attachSink(sink: (event: SessionEvent) => void): void {
    this.writeThrough = sink
  }

  /** 额外监听（SSE / 终端 trace 用；不影响落盘）。 */
  onEvent(listener: (event: SessionEvent) => void): () => void {
    this.listeners.push(listener)
    return () => {
      const index = this.listeners.indexOf(listener)
      if (index >= 0) this.listeners.splice(index, 1)
    }
  }

  get events(): readonly SessionEvent[] {
    return this.log
  }

  surfaceNodes(): readonly number[] {
    return this.nodes
  }

  eventAt(seq: number): SessionEvent | undefined {
    return this.log[seq]
  }

  private rebuildSurface(): void {
    this.nodes = []
    for (const event of this.log) {
      if (event.surfaceOp !== undefined) this.applySurface(event.seq, event.surfaceOp)
    }
  }

  private applySurface(seq: number, op: SurfaceOp): void {
    if (op === 'append') {
      this.nodes.push(seq)
      return
    }
    const startIndex = this.nodes.indexOf(op.startSeq)
    const endIndex = this.nodes.indexOf(op.endSeq)
    if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
      throw new Error(`replace 区间 [${op.startSeq}, ${op.endSeq}] 不是有效的 surface 区间`)
    }
    // ★ 替换节点插在被遮蔽区间的位置，而不是接到末尾，否则压缩后的摘要会跑到历史最后。
    this.nodes.splice(startIndex, endIndex - startIndex + 1, seq)
  }

  private nextSeq(): number {
    const last = this.log.at(-1)
    return last === undefined ? 0 : last.seq + 1
  }

  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    intent?: SurfaceIntent,
  ): SessionEvent {
    if (intent !== undefined && !isSurfaceEventType(type)) {
      throw new Error(`${type} 不产出消息，不能带 surfaceOp`)
    }
    const surfaceOp: SurfaceOp | undefined = isSurfaceEventType(type)
      ? intent?.surfaceOp ?? 'append'
      : undefined

    if (surfaceOp !== undefined && surfaceOp !== 'append') {
      const startIndex = this.nodes.indexOf(surfaceOp.startSeq)
      const endIndex = this.nodes.indexOf(surfaceOp.endSeq)
      if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
        throw new Error(`replace 区间 [${surfaceOp.startSeq}, ${surfaceOp.endSeq}] 内没有有效的 surface 节点`)
      }
      const shadowed = this.nodes.slice(startIndex, endIndex + 1)
      const cited = new Set(intent?.sourceEventSeqs ?? [])
      for (const node of shadowed) {
        if (!cited.has(node)) throw new Error(`replace 没有引用被遮蔽的节点 #${node}`)
      }
    }

    const seq = this.nextSeq()
    const event = {
      type,
      seq,
      time: Date.now(),
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
      ...(intent?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: intent.sourceEventSeqs }),
    } as SessionEvent

    this.log.push(event as SessionEvent)
    if (surfaceOp !== undefined) this.applySurface(seq, surfaceOp)
    this.writeThrough?.(event as SessionEvent)
    for (const listener of this.listeners) listener(event as SessionEvent)
    return event
  }

  /** 最近一个指定来源的用户上下文节点的 seq。 */
  lastUserMessageNode(source: MessageSource): number | undefined {
    for (let index = this.nodes.length - 1; index >= 0; index -= 1) {
      const seq = this.nodes[index]
      if (seq === undefined) continue
      const event = this.log[seq]
      if (event?.type === 'user/message' && event.data.source === source) return seq
    }
    return undefined
  }

  /** 最近一个"运行时上下文"节点的 seq。 */
  lastRuntimeContextNode(): number | undefined {
    return this.lastUserMessageNode('runtime-context')
  }

  /** 最近一个"系统提示词"节点的 seq（系统提示词变化时原地替换，避免保留旧版本）。 */
  lastSystemNode(): number | undefined {
    for (let index = this.nodes.length - 1; index >= 0; index -= 1) {
      const seq = this.nodes[index]
      if (seq === undefined) continue
      const event = this.log[seq]
      if (event?.type === 'system/message') return seq
    }
    return undefined
  }

  /** 把一条消息事件投影成模型消息；不产出消息时返回 null。 */
  deriveEventMessage(event: SessionEvent): Message | null {
    switch (event.type) {
      case 'system/message':
        return event.data.text ? { role: 'system', text: event.data.text } : null
      case 'user/message':
        return {
          role: 'user',
          text: event.data.text,
          source: event.data.source,
          ...(event.data.images === undefined || event.data.images.length === 0
            ? {}
            : { images: [...event.data.images] }),
        }
      case 'assistant/message': {
        const { text, toolCalls, reasoning } = event.data
        if (!text && toolCalls.length === 0) return null
        return {
          role: 'assistant',
          text,
          ...(reasoning === undefined || reasoning === '' ? {} : { reasoning }),
          ...(toolCalls.length > 0 ? { toolCalls: [...toolCalls] } : {}),
        }
      }
      case 'tool/result':
        return {
          role: 'tool',
          text: event.data.content,
          toolCallId: event.data.callId,
          isError: event.data.isError,
          ...(event.data.images === undefined || event.data.images.length === 0
            ? {}
            : { images: [...event.data.images] }),
        }
      default:
        return null
    }
  }

  /** 从 surface 投影出模型历史。 */
  deriveMessages(): Message[] {
    const messages: Message[] = []
    for (const seq of this.nodes) {
      const event = this.log[seq]
      if (event === undefined) continue
      const message = this.deriveEventMessage(event)
      if (message !== null) messages.push(message)
    }
    return messages
  }

  systemText(): string | undefined {
    for (let index = this.log.length - 1; index >= 0; index -= 1) {
      const event = this.log[index]
      if (event?.type === 'system/message' && event.data.text) return event.data.text
    }
    return undefined
  }

  /** 会话标题 = 最近一次手动重命名；没有（或清空）时回退到第一条真实用户消息。 */
  title(): string {
    for (let index = this.log.length - 1; index >= 0; index -= 1) {
      const event = this.log[index]
      if (event?.type !== 'session/renamed') continue
      const renamed = event.data.title.trim()
      if (renamed !== '') return renamed.length > 72 ? `${renamed.slice(0, 72)}…` : renamed
      break
    }
    for (const event of this.log) {
      if (event.type === 'user/message' && event.data.source === 'user') {
        const flat = event.data.text.replace(/\s+/g, ' ').trim()
        return flat.length > 72 ? `${flat.slice(0, 72)}…` : flat
      }
    }
    return '（未命名会话）'
  }

  lastUserText(): string | undefined {
    for (let index = this.log.length - 1; index >= 0; index -= 1) {
      const event = this.log[index]
      if (event?.type === 'user/message' && event.data.source === 'user') return event.data.text
    }
    return undefined
  }

  nextTurn(): number {
    let last = 0
    for (const event of this.log) {
      if (event.type === 'turn/start') last = Math.max(last, event.data.turn)
    }
    return last + 1
  }

  currentTurn(): number | null {
    let turn: number | null = null
    for (const event of this.log) {
      if (event.type === 'turn/start') turn = event.data.turn
      else if (event.type === 'turn/end') turn = null
    }
    return turn
  }

  openTail(): OpenTail | null {
    let turn: number | null = null
    let step: number | null = null
    const pending = new Map<string, PendingCall>()

    for (const event of this.log) {
      switch (event.type) {
        case 'turn/start':
          turn = event.data.turn
          step = null
          pending.clear()
          break
        case 'turn/end':
          turn = null
          step = null
          pending.clear()
          break
        case 'step/start':
          step = event.data.step
          break
        case 'step/end':
          step = null
          pending.clear()
          break
        case 'assistant/message':
          for (const call of event.data.toolCalls) {
            pending.set(call.id, {
              callId: call.id,
              name: call.name,
              turn: turn ?? 0,
              step: step ?? 0,
              started: false,
            })
          }
          break
        case 'tool/call': {
          const entry = pending.get(event.data.callId)
          if (entry !== undefined) entry.started = true
          break
        }
        case 'tool/result':
          pending.delete(event.data.callId)
          break
        default:
          break
      }
    }

    if (turn === null) return null
    return { turn, step, pending: [...pending.values()] }
  }

  /**
   * 修复崩溃尾部：为没有结果的调用补一条"结果未知"的错误结果，闭合 step/turn。
   * 它只追加，不改写任何已提交行。
   */
  repair(): SessionEvent[] {
    const tail = this.openTail()
    if (tail === null) return []
    const closers: SessionEvent[] = []
    for (const call of tail.pending) {
      const code = call.started ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_NOT_STARTED'
      closers.push(
        this.append('tool/result', {
          turn: call.turn,
          step: call.step,
          callId: call.callId,
          name: call.name,
          content: CLOSER_TEXT[call.started ? 'started' : 'notStarted'],
          isError: true,
          error: { name: call.started ? 'ToolOutcomeUnknownError' : 'ToolNotStartedError', code },
        }),
      )
    }
    if (tail.step !== null) closers.push(this.append('step/end', { turn: tail.turn, step: tail.step }))
    closers.push(this.append('turn/end', { turn: tail.turn, reason: { kind: 'interrupted' } }))
    return closers
  }

  usage(): TokenUsage {
    const total: TokenUsage = { input: 0, output: 0, estimated: false }
    for (const event of this.log) {
      if (event.type !== 'assistant/message' || event.data.usage === undefined) continue
      total.input += event.data.usage.input
      total.output += event.data.usage.output
      if (event.data.usage.cacheHitTokens !== undefined) {
        total.cacheHitTokens = (total.cacheHitTokens ?? 0) + event.data.usage.cacheHitTokens
      }
      if (event.data.usage.cacheMissTokens !== undefined) {
        total.cacheMissTokens = (total.cacheMissTokens ?? 0) + event.data.usage.cacheMissTokens
      }
      if (event.data.usage.estimated === true) total.estimated = true
    }
    return total
  }

  todos(): TodoItem[] {
    // 计划只属于写入它的那一轮：新一轮没有更新计划时，不把上一轮的旧计划继续挂在 UI 底部。
    // 兼容没有 turn/start 的旧日志/合成日志：此时退回“最近一次 todo/updated”。
    let latestTurnStart = -1
    for (let index = this.log.length - 1; index >= 0; index -= 1) {
      if (this.log[index]?.type === 'turn/start') {
        latestTurnStart = index
        break
      }
    }
    const from = latestTurnStart === -1 ? 0 : latestTurnStart
    for (let index = this.log.length - 1; index >= from; index -= 1) {
      const event = this.log[index]
      if (event?.type === 'todo/updated') return event.data.todos
    }
    return []
  }

  /** `inspect` 用：各类事件计数 + surface 状态。 */
  stats(): SessionStats {
    let turns = 0
    let steps = 0
    let toolCalls = 0
    let toolResults = 0
    let toolErrors = 0
    let compactions = 0
    let shadowed = 0
    for (const event of this.log) {
      switch (event.type) {
        case 'turn/start':
          turns += 1
          break
        case 'step/start':
          steps += 1
          break
        case 'tool/call':
          toolCalls += 1
          break
        case 'tool/result':
          toolResults += 1
          if (event.data.isError) toolErrors += 1
          break
        case 'compaction/summary':
          compactions += 1
          shadowed += event.data.shadowedSeqs.length
          break
        default:
          break
      }
    }
    return {
      events: this.log.length,
      turns,
      steps,
      toolCalls,
      toolResults,
      toolErrors,
      messages: this.deriveMessages().length,
      nodes: this.nodes.length,
      compactions,
      shadowed,
      usage: this.usage(),
    }
  }
}
