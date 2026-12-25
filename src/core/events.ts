/**
 * PorterAI Harness · 会话事件
 *
 * 一条纪律：**日志是唯一真相，模型历史是投影。**
 *
 * - 所有事件只追加，落盘为 JSONL（core/persistence.ts）；
 * - 只有"消息事件"会进入 surface，从而进入模型历史；
 * - 压缩不改写旧行，而是用 `surfaceOp: replace` **遮蔽**旧节点，旧行仍可审计、可回放；
 * - 运行时上下文只追加新快照，不改写早期消息，避免破坏模型的前缀缓存。
 *
 * `todo/updated`、`approval/*`、`compaction/*` 都是 log-only 事件：它们不产生模型消息，
 * 但让 UI 与审计能看到"计划是什么、谁批准了什么、什么时候压过上下文"。
 */

import type {
  ImagePart,
  MessageSource,
  QuestionAnswer,
  QuestionItem,
  ToolCall,
  ToolSpec,
  TokenUsage,
  WorkspaceChangesSummary,
} from './types.js'

export type { MessageSource } from './types.js'

export type TurnEndReason =
  | { kind: 'completed' }
  | { kind: 'max-tokens' }
  | { kind: 'max-steps' }
  | { kind: 'error'; message: string; code?: string }
  | { kind: 'aborted'; reason: string }
  | { kind: 'interrupted' }

/** 消息如何进入 surface。`replace` 的区间是**消息节点的 seq**，两端都包含。 */
export type SurfaceOp =
  | 'append'
  | { op: 'replace'; startSeq: number; endSeq: number }

export interface SurfaceIntent {
  surfaceOp: SurfaceOp
  /** replace 时必须列出被遮蔽的全部节点 seq，便于审计与计费 */
  sourceEventSeqs?: number[]
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  id: string
  content: string
  status: TodoStatus
}

export interface ApprovalSummary {
  approvalId: string
  callId: string
  tool: string
  reason: string
  code: string
}

/** 系统提示词版本中的单个分段，供轨迹展示与更新对比。 */
export interface PromptSectionSnapshot {
  name: string
  order: number
  chars: number
  text: string
}

/** 一次模型请求的非消息输入：模型标识与完整工具定义。 */
export interface RequestHeaderSnapshot {
  provider: string
  model: string
  tools: ToolSpec[]
  /** 发送时的采样配置；旧 header 可能没有此字段。 */
  config?: {
    temperature: number
    maxOutputTokens?: number
    streaming: boolean
  }
}

export interface RequestEventData {
  requestId: string
  turn: number
  step: number
  kind: 'chat' | 'compaction'
  headerSeq: number
}

export interface SessionEventMap {
  'turn/start': { turn: number }
  'turn/end': { turn: number; reason: TurnEndReason }
  /** 用户自定义会话名称（log-only；空字符串表示恢复自动标题） */
  'session/renamed': { title: string }
  'step/start': { turn: number; step: number }
  'step/end': { turn: number; step: number }
  'system/message': {
    text: string
    /** 新会话记录分段快照；旧会话可能只有整段 text。 */
    sections?: PromptSectionSnapshot[]
  }
  'user/message': { text: string; source: MessageSource; images?: ImagePart[] }
  'assistant/message': {
    text: string
    /** DeepSeek/兼容端点的 reasoning_content；只展示和审计，不回传模型历史 */
    reasoning?: string
    toolCalls: ToolCall[]
    usage?: TokenUsage
    model?: string
  }
  'request/header': {
    header: RequestHeaderSnapshot
    reason: 'initial' | 'change'
  }
  'request': RequestEventData
  'tool/call': { turn: number; step: number; callId: string; name: string; args: string }
  'tool/result': {
    turn: number
    step: number
    callId: string
    name: string
    content: string
    isError: boolean
    /** 工具返回的可选结构化信息（供 UI 展示，不进入模型上下文） */
    metadata?: Record<string, unknown>
    /** 工具结果附带的图片（如 read_image）；会进入模型上下文与日志 */
    images?: ImagePart[]
    durationMs?: number
    error?: { name: string; code: string }
  }
  'todo/updated': { todos: TodoItem[] }
  'approval/requested': ApprovalSummary
  'approval/decided': { approvalId: string; approved: boolean; by: string }
  /** ask_user_question 向用户发问（log-only；回答通过工具结果回到模型）。 */
  'question/requested': { questionId: string; sessionId: string; questions: QuestionItem[] }
  'question/answered': {
    questionId: string
    /** answered：用户提交了回答；其余为未拿到回答的原因 */
    outcome: 'answered' | 'cancelled' | 'timeout' | 'unavailable' | 'channel-error' | 'shutdown'
    answers?: QuestionAnswer[]
    by?: string
  }
  /** 一轮结束后自动记录的工作区改动摘要（log-only；不进入模型历史）。 */
  'workspace/changes': WorkspaceChangesSummary

  /* ── 压缩：裁剪/开始/摘要/结束 log-only + 一条替换消息 ───────────────── */
  'compaction/start': { compactionId: string; turn: number | null }
  'compaction/prune': {
    thresholdChars: number
    prunedSeqs: number[]
    beforeChars: number
    afterChars: number
  }
  'compaction/summary': {
    compactionId: string
    summary: string
    shadowedRange: { start: number; end: number }
    shadowedSeqs: number[]
    shadowedTokenCount: number
    provider: string
    model: string
  }
  'compaction/end': { compactionId: string; error?: string }
}

export type SessionEventType = keyof SessionEventMap

export type SessionEvent = {
  [K in SessionEventType]: {
    type: K
    /** 会话内唯一、从 0 连续递增 */
    seq: number
    /** epoch ms */
    time: number
    data: SessionEventMap[K]
    /** 只有消息事件能带：它如何进入消息序列 */
    surfaceOp?: SurfaceOp
    /** replace 时被遮蔽的节点 seq */
    sourceEventSeqs?: number[]
  }
}[SessionEventType]

/** 会产出模型可见消息的事件类型（其余事件不进 surface）。 */
export const SURFACE_EVENT_TYPES: ReadonlySet<SessionEventType> = new Set([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

export function isSurfaceEventType(type: SessionEventType): boolean {
  return SURFACE_EVENT_TYPES.has(type)
}

/** 给 `inspect` / 日志用的一行摘要。 */
export function describeEvent(event: SessionEvent): string {
  switch (event.type) {
    case 'turn/start':
      return `turn ${event.data.turn}`
    case 'turn/end':
      return `turn ${event.data.turn} · ${event.data.reason.kind}${
        event.data.reason.kind === 'error' ? `: ${event.data.reason.message}` : ''
      }`
    case 'step/start':
    case 'step/end':
      return `turn ${event.data.turn} step ${event.data.step}`
    case 'system/message':
      return `system · ${preview(event.data.text, 50)}`
    case 'user/message':
      return `${event.data.source} · ${preview(event.data.text, 50)}`
    case 'assistant/message': {
      const calls = event.data.toolCalls.length
      return `assistant · ${preview(event.data.text, 40)}${calls > 0 ? ` [+${calls} tool call]` : ''}`
    }
    case 'request/header':
      return `request/header · ${event.data.header.provider}:${event.data.header.model} · ${event.data.header.tools.length} tools · ${event.data.reason}`
    case 'request':
      return `request ${event.data.requestId} · turn ${event.data.turn} step ${event.data.step}`
    case 'session/renamed':
      return event.data.title === '' ? '恢复自动会话名称' : `重命名会话：${preview(event.data.title, 60)}`
    case 'tool/call':
      return `→ ${event.data.name} ${preview(event.data.args, 40)}`
    case 'tool/result': {
      const status = event.data.isError ? `error${event.data.error ? `:${event.data.error.code}` : ''}` : 'ok'
      return `← ${event.data.name} [${status}] ${preview(event.data.content, 40)}`
    }
    case 'todo/updated':
      return `todos ${event.data.todos.length} 项`
    case 'approval/requested':
      return `需要批准：${event.data.tool} · ${preview(event.data.reason, 60)}`
    case 'approval/decided':
      return `${event.data.approved ? '批准' : '拒绝'} ${event.data.approvalId}（${event.data.by}）`
    case 'question/requested': {
      const first = event.data.questions[0]
      return `向用户提问 ${event.data.questions.length} 项${first === undefined ? '' : `：${preview(first.question, 60)}`}`
    }
    case 'question/answered': {
      const how = event.data.outcome === 'answered' ? `已回答${event.data.by === undefined ? '' : `（${event.data.by}）`}` : event.data.outcome
      return `${how} ${event.data.questionId}`
    }
    case 'workspace/changes':
      return `workspace changes · ${event.data.files.length}/${event.data.total} 个文件`
    case 'compaction/start':
      return `compaction ${event.data.compactionId} 开始`
    case 'compaction/prune':
      return `裁剪 ${event.data.prunedSeqs.length} 个工具结果（${event.data.beforeChars} → ${event.data.afterChars} 字符）`
    case 'compaction/summary':
      return `摘要 ${event.data.shadowedSeqs.length} 个节点 → 约 ${event.data.shadowedTokenCount} token`
    case 'compaction/end':
      return `compaction ${event.data.compactionId} 结束${
        event.data.error === undefined ? '' : `（${event.data.error}）`
      }`
  }
}

function preview(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}
