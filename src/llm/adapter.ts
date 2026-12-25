/**
 * PorterAI Harness · 模型适配器契约
 *
 * 循环只看见这个接口，所以：
 *   - 换厂商 → 写一个新 adapter（或换 baseUrl，走 OpenAI 兼容协议）；
 *   - 想离线测试 → 用 scripted adapter；
 *   - 想接私有网关 → 同一个接口。
 *
 * `onTextDelta` 是**瞬态**回调：只用于"边生成边显示"，不落日志。
 * 整段文本在提交时才写 `assistant/message`——日志不会被 token 刷爆。
 */

import type { Message, TokenUsage, ToolCall, ToolSpec } from '../core/types.js'

export interface LlmRequest {
  messages: readonly Message[]
  tools: readonly ToolSpec[]
}

export interface LlmCallOptions {
  signal?: AbortSignal
  /** 流式文本增量（瞬态，不落日志） */
  onTextDelta?: (delta: string) => void
  /** 流式思考内容增量（瞬态，不落日志；最终整段写入 assistant/message.reasoning） */
  onReasoningDelta?: (delta: string) => void
  /** 流式响应中途失败、准备重试前清理已展示的部分输出（仅 UI 瞬态，无日志） */
  onStreamReset?: () => void
}

export interface LlmResponse {
  text: string
  /** 模型返回的思考内容（如 DeepSeek 的 reasoning_content；仅展示/审计，不回传模型） */
  reasoning?: string
  toolCalls: ToolCall[]
  usage?: TokenUsage
  finishReason?: string
  model?: string
}

export interface LlmAdapter {
  readonly id: string
  readonly name: string
  call(request: LlmRequest, options?: LlmCallOptions): Promise<LlmResponse>
}

export interface AdapterFactoryContext {
  apiKey: string
  baseUrl: string
  model: string
  headers: Record<string, string>
  temperature: number
  maxOutputTokens?: number
  requestTimeoutMs: number
  retries: number
  streaming: boolean
}
