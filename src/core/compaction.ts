/**
 * PorterAI Harness · 上下文压缩
 *
 * 顺序是契约，不能乱：
 *   compaction/prune                         压缩前裁剪超大工具结果（log-only）
 *   compaction/start                         拿锁（log-only）
 *   compaction/summary                       摘要 + 被遮蔽范围 + 影子 token + 谁写的（log-only）
 *   user/message {source: compact-checkpoint} 紧邻被遮蔽区间，带 replace
 *   compaction/end                           放锁
 *
 * 三个必须解释清楚的点：
 *   1. **旧消息不删除**，只是被遮蔽；日志仍可审计、可回放。
 *   2. **摘要也是一条模型可见消息**，所以它必须进日志——"模型可见即已记录"。
 *   3. **被遮蔽的每个节点都写进 sourceEventSeqs**，于是"这条摘要替代了什么"可查，
 *      也能按影子价格估算省下的 token。
 *
 * 切点必须落在安全边界：保留的尾巴不能以 tool/result 开头（多数厂商协议会拒绝
 * "没有对应 assistant 调用的孤立工具结果"），所以会往后多压几条。
 */

import type { Message } from './types.js'
import type { SessionEvent } from './events.js'
import type { SessionLog } from './session.js'
import { estimateMessagesTokens, estimateMessageTokens } from './tokens.js'

export type Summarizer = (messages: readonly Message[]) => Promise<string>

export interface CompactionOptions {
  /** 上下文窗口预算（token） */
  maxTokens: number
  /** 是否在真正摘要前先裁剪过大的工具结果（默认 true） */
  pruneToolResults?: boolean
  /** 单个工具结果超过多少字符就裁剪 */
  toolResultPruneThresholdChars?: number
  /** 裁剪时保留的开头字符数 */
  toolResultPruneHeadChars?: number
  /** 裁剪时保留的结尾字符数 */
  toolResultPruneTailChars?: number
  /** 保留最近多少个消息节点不压 */
  keepTail: number
  /** 给下一轮请求预留的空间 */
  reserveTokens: number
  summarize: Summarizer
  provider: string
  model: string
  /** 压缩失败时的回调（默认静默：压缩失败不能拖垮整轮） */
  onError?: (error: unknown) => void
}

export interface CompactionRecord {
  compactionId: string
  shadowedSeqs: number[]
  beforeTokens: number
  afterTokens: number
}

interface Entry {
  seq: number
  event: SessionEvent
  message: Message
}

const DEFAULT_PRUNE_THRESHOLD = 8_192
const DEFAULT_PRUNE_HEAD = 4_096
const DEFAULT_PRUNE_TAIL = 1_024
const TOOL_RESULT_PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

function collectEntries(session: SessionLog): Entry[] {
  const entries: Entry[] = []
  for (const seq of session.surfaceNodes()) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const message = session.deriveEventMessage(event)
    if (message !== null) entries.push({ seq, event, message })
  }
  return entries
}

function pruneToolResultContent(text: string, options: CompactionOptions): string | null {
  const threshold = options.toolResultPruneThresholdChars ?? DEFAULT_PRUNE_THRESHOLD
  const chars = Array.from(text)
  if (chars.length <= threshold) return null

  const markerChars = Array.from(TOOL_RESULT_PRUNE_MARKER).length
  let head = Math.min(options.toolResultPruneHeadChars ?? DEFAULT_PRUNE_HEAD, threshold)
  let tail = Math.min(options.toolResultPruneTailChars ?? DEFAULT_PRUNE_TAIL, threshold)
  if (head + markerChars + tail > threshold) {
    const available = threshold - markerChars
    if (available <= 0) return chars.slice(0, threshold).join('')
    head = Math.min(head, available)
    tail = Math.min(tail, Math.max(0, available - head))
  }
  return `${chars.slice(0, head).join('')}${TOOL_RESULT_PRUNE_MARKER}${
    tail > 0 ? chars.slice(chars.length - tail).join('') : ''
  }`
}

function pruneLargeToolResults(session: SessionLog, options: CompactionOptions): {
  prunedSeqs: number[]
  beforeChars: number
  afterChars: number
} {
  const threshold = options.toolResultPruneThresholdChars ?? DEFAULT_PRUNE_THRESHOLD
  if (options.pruneToolResults === false) return { prunedSeqs: [], beforeChars: 0, afterChars: 0 }

  const targets: Array<{ seq: number; event: Extract<SessionEvent, { type: 'tool/result' }>; content: string; before: number; after: number }> = []
  for (const seq of session.surfaceNodes()) {
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') continue
    const before = Array.from(event.data.content).length
    if (before <= threshold) continue
    const content = pruneToolResultContent(event.data.content, options)
    if (content === null) continue
    targets.push({ seq, event, content, before, after: Array.from(content).length })
  }
  for (const target of targets) {
    session.append(
      'tool/result',
      { ...target.event.data, content: target.content },
      {
        surfaceOp: { op: 'replace', startSeq: target.seq, endSeq: target.seq },
        sourceEventSeqs: [target.seq],
      },
    )
  }
  if (targets.length > 0) {
    session.append('compaction/prune', {
      thresholdChars: threshold,
      prunedSeqs: targets.map((target) => target.seq),
      beforeChars: targets.reduce((total, target) => total + target.before, 0),
      afterChars: targets.reduce((total, target) => total + target.after, 0),
    })
  }
  return {
    prunedSeqs: targets.map((target) => target.seq),
    beforeChars: targets.reduce((total, target) => total + target.before, 0),
    afterChars: targets.reduce((total, target) => total + target.after, 0),
  }
}

/** 触发阈值：超过 `maxTokens - reserveTokens` 就压。 */
export function shouldCompact(messages: readonly Message[], options: Pick<CompactionOptions, 'maxTokens' | 'reserveTokens'>): boolean {
  return estimateMessagesTokens(messages) > Math.max(1, options.maxTokens - options.reserveTokens)
}

/**
 * 需要就压一次；不需要返回 null。
 * 只应在 step 边界调用（压缩期间不应有正在进行的请求）。
 */
export async function compactIfNeeded(
  session: SessionLog,
  options: CompactionOptions,
): Promise<CompactionRecord | null> {
  let entries = collectEntries(session)
  let beforeMessages = entries.map((entry) => entry.message)
  if (!shouldCompact(beforeMessages, options)) return null

  const pruned = pruneLargeToolResults(session, options)
  if (pruned.prunedSeqs.length > 0) {
    entries = collectEntries(session)
    beforeMessages = entries.map((entry) => entry.message)
    if (!shouldCompact(beforeMessages, options)) return null
  }
  const beforeTokens = estimateMessagesTokens(beforeMessages)

  // 系统提示词节点不压：它是"我是谁"，每轮都要用。
  const start = entries[0]?.event.type === 'system/message' ? 1 : 0
  let cut = Math.max(start, entries.length - options.keepTail)

  // 安全边界：保留的第一条不能是孤立 tool 结果。
  while (cut < entries.length && entries[cut]?.message.role === 'tool') cut += 1
  if (cut >= entries.length) return null // 全是工具结果，没有安全切点
  if (cut - start < 2) return null

  const shadowed = entries.slice(start, cut)
  const first = shadowed[0]
  const last = shadowed.at(-1)
  if (first === undefined || last === undefined) return null

  const toSummarize: Message[] = []
  for (const entry of shadowed) {
    // 运行时/时间/项目说明/技能上下文不进摘要：它们不是"发生过的事"，只是当时的快照。
    if (
      entry.event.type === 'user/message' &&
      (entry.event.data.source === 'runtime-context'
        || entry.event.data.source === 'time-context'
        || entry.event.data.source === 'instructions-context'
        || entry.event.data.source === 'skills-context')
    ) continue
    toSummarize.push(entry.message)
  }
  while (toSummarize[0]?.role === 'tool') toSummarize.shift()
  if (toSummarize.length === 0) return null

  let summary = ''
  try {
    summary = (await options.summarize(toSummarize)).trim()
  } catch (error) {
    options.onError?.(error)
    return null
  }
  if (summary === '') return null

  const compactionId = `cmp-${Date.now().toString(36)}`
  const shadowedSeqs = shadowed.map((entry) => entry.seq)
  const shadowedTokenCount = toSummarize.reduce((total, message) => total + estimateMessageTokens(message), 0)

  session.append('compaction/start', { compactionId, turn: session.currentTurn() })
  session.append('compaction/summary', {
    compactionId,
    summary,
    shadowedRange: { start: first.seq, end: last.seq },
    shadowedSeqs,
    shadowedTokenCount,
    provider: options.provider,
    model: options.model,
  })
  session.append(
    'user/message',
    {
      text:
        `以下是更早对话的摘要（遮蔽了 ${shadowedSeqs.length} 条消息，约 ${shadowedTokenCount} token）：\n\n` +
        summary,
      source: 'compact-checkpoint',
    },
    {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: last.seq },
      sourceEventSeqs: shadowedSeqs,
    },
  )
  session.append('compaction/end', { compactionId })

  return {
    compactionId,
    shadowedSeqs,
    beforeTokens,
    afterTokens: estimateMessagesTokens(session.deriveMessages()),
  }
}

/** 离线/降级用的模板摘要器：确定性、不花 token。 */
export async function templateSummarizer(messages: readonly Message[]): Promise<string> {
  const asks = messages
    .filter((message) => message.role === 'user')
    .map((message) => message.text.replace(/\s+/g, ' ').slice(0, 160))
  const actions = messages.flatMap((message) => message.toolCalls?.map((call) => call.name) ?? [])
  const failures = messages
    .filter((message) => message.role === 'tool' && message.isError)
    .map((message) => message.text.replace(/\s+/g, ' ').slice(0, 120))
  return [
    '（模板摘要：模型不可用时的降级结果）',
    asks.length > 0 ? `用户目标：${asks.join(' / ')}` : '用户目标：（未记录）',
    actions.length > 0
      ? `执行的工具：${[...new Set(actions)].join(', ')}（共 ${actions.length} 次）`
      : '未调用工具',
    failures.length > 0 ? `失败记录：${failures.join('；')}` : '没有失败记录',
  ].join('\n')
}

/** 给 `inspect` 用的影子价格（压缩省下多少 token）。 */
export function shadowedSavings(record: CompactionRecord): number {
  return Math.max(0, record.beforeTokens - record.afterTokens)
}
