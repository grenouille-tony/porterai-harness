/**
 * PorterAI Harness · 单次模型请求详情
 *
 * 请求边界只记日志（request），真正的 messages 从请求发生前的 surface 重放；
 * system prompt、上下文替换、工具结果都以当时生效的版本为准，而不是当前会话状态。
 */

import { buildOpenAiRequestBody, shouldReplayReasoning } from '../llm/openai.js'
import type { RequestHeaderSnapshot } from './events.js'
import { SessionLog } from './session.js'
import type { Message } from './types.js'

export interface RequestWireView {
  format: 'openai-chat-completions'
  body: Record<string, unknown>
}

export interface RequestDetailView {
  requestId: string
  turn: number
  step: number
  kind: 'chat' | 'compaction'
  headerSeq: number
  time: number
  header: RequestHeaderSnapshot
  messages: Message[]
  wire?: RequestWireView
  wireUnavailable?: string
}

/**
 * 取某个 requestId 的完整输入。找不到时返回 undefined（旧会话没有 request 事件）。
 */
export function getRequestDetail(session: SessionLog, requestId: string): RequestDetailView | undefined {
  const requestEvent = session.events.find(
    (event) => event.type === 'request' && event.data.requestId === requestId,
  )
  if (requestEvent === undefined || requestEvent.type !== 'request') return undefined
  const headerEvent = session.events.find((event) => event.seq === requestEvent.data.headerSeq)
  if (headerEvent === undefined || headerEvent.type !== 'request/header') return undefined

  // 重放到 request 事件为止。new SessionLog 会重新应用 surfaceOp，
  // 因此这里拿到的是该次请求当时生效的 system/messages，而不是最终状态。
  const prefix = new SessionLog(session.id, session.events.slice(0, requestEvent.seq + 1))
  const messages = prefix.deriveMessages()
  const header = headerEvent.data.header
  let wire: RequestWireView | undefined
  let wireUnavailable: string | undefined

  if (header.config === undefined) {
    wireUnavailable = '该请求没有记录采样配置（可能是旧会话）'
  } else if (header.provider === 'mock' || header.provider === 'scripted') {
    wireUnavailable = '当前适配器不发送 HTTP 请求（mock / scripted）'
  } else {
    wire = {
      format: 'openai-chat-completions',
      body: buildOpenAiRequestBody(
        { messages, tools: header.tools },
        {
          model: header.model,
          temperature: header.config.temperature,
            ...(header.config.maxOutputTokens === undefined
              ? {}
              : { maxOutputTokens: header.config.maxOutputTokens }),
            streaming: header.config.streaming,
            includeReasoning: shouldReplayReasoning(header.provider, header.model),
          },
      ),
    }
  }

  return {
    requestId: requestEvent.data.requestId,
    turn: requestEvent.data.turn,
    step: requestEvent.data.step,
    kind: requestEvent.data.kind,
    headerSeq: requestEvent.data.headerSeq,
    time: requestEvent.time,
    header,
    messages,
    ...(wire === undefined ? {} : { wire }),
    ...(wireUnavailable === undefined ? {} : { wireUnavailable }),
  }
}
