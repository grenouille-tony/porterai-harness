/**
 * PorterAI Harness · OpenAI 兼容适配器
 *
 * 一个适配器覆盖 DeepSeek / OpenAI / OpenRouter / Ollama / vLLM / LM Studio 等
 * 所有说 Chat Completions 协议的服务。换厂商通常只需要改 `baseUrl` + `model`。
 *
 * 生产细节：
 *   - **流式**：逐 token 回调 `onTextDelta`，同时累积 tool_calls 片段；整段文本只在提交时落日志；
 *   - **重试**：429/5xx/网络错误指数退避，尊重 `Retry-After`；一旦已经输出过 token 就不再重试
 *     （否则用户会看到重复文本）；
 *   - **超时/取消**：每次尝试独立超时；用户取消时抛 `LLM_ABORTED`，不做无意义重试；
 *   - **坏 JSON 参数**：不炸循环，把原文塞进 `__parseError` 交给 schema 校验报 INVALID_ARGS。
 */

import { HarnessError } from '../core/errors.js'
import { estimateMessagesTokens, estimateTokens } from '../core/tokens.js'
import { redactValue } from '../security/redact.js'
import type { ImagePart, Message, TokenUsage, ToolCall } from '../core/types.js'
import type { AdapterFactoryContext, LlmAdapter, LlmCallOptions, LlmRequest, LlmResponse } from './adapter.js'
import { parseSse } from './sse.js'

interface WireToolCall {
  id?: string
  type?: 'function'
  function?: { name?: string; arguments?: string }
  /** 流式增量里的索引 */
  index?: number
}

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null | WireContentPart[]
  /** DeepSeek 思考模式 + tools 时需要回传的历史思维链 */
  reasoning_content?: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

interface WireUsage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
}

interface ChatCompletionChunk {
  model?: string
  choices?: Array<{
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
      tool_calls?: WireToolCall[]
    }
    message?: {
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
      tool_calls?: WireToolCall[]
    }
    finish_reason?: string | null
  }>
  usage?: WireUsage
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504])

/** DeepSeek 思考模式在携带 tools 时要求完整回传历史 reasoning_content。 */
export function shouldReplayReasoning(provider: string, model: string): boolean {
  return provider.toLowerCase() === 'deepseek' || model.toLowerCase().includes('deepseek')
}

export function createOpenAiAdapter(context: AdapterFactoryContext, id = 'openai'): LlmAdapter {
  const includeReasoning = shouldReplayReasoning(id, context.model)
  return {
    id,
    name: `${id}:${context.model}`,
    async call(request: LlmRequest, options: LlmCallOptions = {}): Promise<LlmResponse> {
      if (context.apiKey === '' && !isLocalEndpoint(context.baseUrl)) {
        throw new HarnessError(
          'LLM_NO_API_KEY',
          `缺少 API key（${context.baseUrl}）。请设置 DEEPSEEK_API_KEY / PORTERAI_API_KEY，` +
            '或运行 `porterai auth set`；离线体验可加 --mock。',
        )
      }

      const streaming = context.streaming && options.onTextDelta !== undefined
      let attempt = 0
      let emittedAny = false

      while (true) {
        try {
          const response = await fetchOnce(context, request, options, streaming, includeReasoning, () => {
            emittedAny = true
          })
          if (response.usage === undefined) {
            response.usage = {
              input: estimateMessagesTokens(request.messages),
              output: estimateTokens(response.text),
              estimated: true,
            }
          }
          if (response.model === undefined) response.model = context.model
          return response
        } catch (error) {
          const retryable = error instanceof HarnessError && error.retryable
          const canResetPartial = emittedAny && typeof options.onStreamReset === 'function'
          if (!retryable || attempt >= context.retries || options.signal?.aborted === true ||
            (emittedAny && !canResetPartial)) throw error
          if (emittedAny) {
            options.onStreamReset?.()
            emittedAny = false
          }
          const delay = backoffMs(attempt, error)
          attempt += 1
          await sleep(delay, options.signal)
        }
      }
    },
  }
}

export interface OpenAiBodyOptions {
  model: string
  temperature: number
  maxOutputTokens?: number
  streaming: boolean
  /** 是否在 assistant 消息上回传 DeepSeek reasoning_content */
  includeReasoning?: boolean
}

/** 与 fetchOnce 共用同一份序列化逻辑；请求详情用它生成 HTTP body 预览。 */
export function buildOpenAiRequestBody(
  request: LlmRequest,
  options: OpenAiBodyOptions,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    messages: toWireMessages(request.messages, options.includeReasoning === true),
    temperature: options.temperature,
    stream: options.streaming,
  }
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
    body.tool_choice = 'auto'
  }
  if (options.maxOutputTokens !== undefined) body.max_tokens = options.maxOutputTokens
  return body
}

async function fetchOnce(
  context: AdapterFactoryContext,
  request: LlmRequest,
  options: LlmCallOptions,
  streaming: boolean,
  includeReasoning: boolean,
  markEmitted: () => void,
): Promise<LlmResponse> {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  if (options.signal?.aborted === true) controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), context.requestTimeoutMs)

  const body = buildOpenAiRequestBody(request, {
    model: context.model,
    temperature: context.temperature,
    ...(context.maxOutputTokens === undefined ? {} : { maxOutputTokens: context.maxOutputTokens }),
    streaming,
    includeReasoning,
  })

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: streaming ? 'text/event-stream' : 'application/json',
    ...context.headers,
  }
  if (context.apiKey !== '') headers.authorization = `Bearer ${context.apiKey}`

  try {
    const response = await fetch(`${context.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      const retryAfter = Number(response.headers.get('retry-after') ?? '')
      throw new HarnessError(
        'LLM_HTTP_ERROR',
        `模型请求失败 ${response.status} ${response.statusText}: ${redactValue(detail.slice(0, 800))}`,
        {
          retryable: RETRYABLE_STATUS.has(response.status),
          details: {
            status: response.status,
            ...(Number.isFinite(retryAfter) ? { retryAfter } : {}),
          },
        },
      )
    }

    if (streaming) {
      return await readStream(
        response,
        context.model,
        options.onTextDelta!,
        markEmitted,
        options.onReasoningDelta,
      )
    }
    const json = (await response.json()) as ChatCompletionChunk
    const choice = json.choices?.[0]
    const message = choice?.message
    const text = normalizeContent(message?.content)
    const reasoning = normalizeContent(message?.reasoning_content ?? message?.reasoning)
    const toolCalls = parseToolCalls(message?.tool_calls ?? [])
    return {
      text,
      ...(reasoning === '' ? {} : { reasoning }),
      toolCalls,
      ...(json.usage === undefined ? {} : { usage: toTokenUsage(json.usage) }),
      ...(choice?.finish_reason === undefined || choice.finish_reason === null
        ? {}
        : { finishReason: choice.finish_reason }),
      model: json.model ?? context.model,
    }
  } catch (error) {
    if (error instanceof HarnessError) throw error
    if (controller.signal.aborted) {
      if (options.signal?.aborted === true) {
        throw new HarnessError('LLM_ABORTED', '模型请求已被取消', { retryable: false })
      }
      throw new HarnessError(
        'LLM_TIMEOUT',
        `模型请求超过 ${context.requestTimeoutMs}ms 未完成（baseUrl=${context.baseUrl}）`,
        { retryable: true },
      )
    }
    const cause = error instanceof Error ? error.message : String(error)
    const transport = isTransportError(error)
    throw new HarnessError(
      'LLM_HTTP_ERROR',
      `${transport ? '模型服务流式响应中断' : '无法连接模型服务'}（${context.baseUrl}）：${cause}`,
      {
      retryable: true,
      cause: error,
      ...(transport ? { details: { transport: true } } : {}),
      },
    )
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

async function readStream(
  response: Response,
  model: string,
  onTextDelta: (delta: string) => void,
  markEmitted: () => void,
  onReasoningDelta?: (delta: string) => void,
): Promise<LlmResponse> {
  let text = ''
  let reasoning = ''
  let finishReason: string | undefined
  let usage: WireUsage | undefined
  const toolAcc = new Map<number, { id?: string; name: string; args: string }>()

  for await (const message of parseSse(response.body)) {
    if (message.data.trim() === '[DONE]') break
    let chunk: ChatCompletionChunk
    try {
      chunk = JSON.parse(message.data) as ChatCompletionChunk
    } catch {
      // 少数网关会插非 JSON 的 keep-alive 行：忽略，不炸整轮。
      continue
    }
    if (chunk.usage !== undefined) usage = chunk.usage
    const choice = chunk.choices?.[0]
    if (choice === undefined) continue
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finishReason = choice.finish_reason
    }
    const delta = choice.delta
    const reasoningDelta = normalizeContent(delta?.reasoning_content ?? delta?.reasoning)
    if (reasoningDelta !== '') {
      reasoning += reasoningDelta
      markEmitted()
      onReasoningDelta?.(reasoningDelta)
    }
    if (delta?.content !== undefined && delta.content !== null && delta.content !== '') {
      text += delta.content
      markEmitted()
      onTextDelta(delta.content)
    }
    for (const call of delta?.tool_calls ?? []) {
      const index = call.index ?? 0
      const entry = toolAcc.get(index) ?? { name: '', args: '' }
      if (call.id !== undefined) entry.id = call.id
      if (call.function?.name !== undefined) entry.name += call.function.name
      if (call.function?.arguments !== undefined) entry.args += call.function.arguments
      toolAcc.set(index, entry)
    }
  }

  const toolCalls: ToolCall[] = []
  for (const [index, entry] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
    if (entry.name === '') continue
    toolCalls.push({
      id: entry.id ?? `call_${index}`,
      name: entry.name,
      args: parseToolArgs(entry.args),
    })
  }

  return {
    text,
    ...(reasoning === '' ? {} : { reasoning }),
    toolCalls,
    ...(usage === undefined ? {} : { usage: toTokenUsage(usage) }),
    ...(finishReason === undefined ? {} : { finishReason }),
    model,
  }
}

function toTokenUsage(usage: WireUsage): TokenUsage {
  const input = usage.prompt_tokens ?? 0
  const output = usage.completion_tokens ?? 0
  const reportedHit = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens
  const reportedMiss = usage.prompt_cache_miss_tokens
  const cacheHitTokens = reportedHit ?? (reportedMiss === undefined ? undefined : Math.max(0, input - reportedMiss))
  const cacheMissTokens = reportedMiss ?? (cacheHitTokens === undefined ? undefined : Math.max(0, input - cacheHitTokens))
  return {
    input,
    output,
    ...(cacheHitTokens === undefined ? {} : { cacheHitTokens }),
    ...(cacheMissTokens === undefined ? {} : { cacheMissTokens }),
  }
}

function toWireMessages(messages: readonly Message[], includeReasoning: boolean): WireMessage[] {
  const out: WireMessage[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      const prefix = message.isError === true ? '[tool error] ' : ''
      out.push({
        role: 'tool',
        content: wireContent(`${prefix}${message.text}`, message.images),
        tool_call_id: message.toolCallId ?? '',
      })
      continue
    }
    if (message.role === 'assistant') {
      const toolCalls = (message.toolCalls ?? []).map((call, index) => ({
        id: call.id === '' ? `call_${index}` : call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }))
      out.push({
        role: 'assistant',
        content: message.text === '' && toolCalls.length > 0 ? null : message.text,
        ...(includeReasoning && message.reasoning !== undefined && message.reasoning !== ''
          ? { reasoning_content: message.reasoning }
          : {}),
        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
      })
      continue
    }
    out.push({
      role: message.role === 'system' ? 'system' : 'user',
      content: wireContent(message.text, message.images),
    })
  }
  return out
}

/** 无图片时保持字符串内容（兼容纯文本模型/端点）；有图片时使用 OpenAI 多模态内容数组。 */
function wireContent(text: string, images: readonly ImagePart[] | undefined): string | WireContentPart[] {
  if (images === undefined || images.length === 0) return text
  const parts: WireContentPart[] = []
  if (text !== '') parts.push({ type: 'text', text })
  for (const image of images) {
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${image.mediaType};base64,${image.dataBase64}` },
    })
  }
  return parts
}

function parseToolCalls(raw: readonly WireToolCall[]): ToolCall[] {
  const out: ToolCall[] = []
  raw.forEach((call, index) => {
    const name = call.function?.name
    if (name === undefined || name === '') return
    out.push({
      id: call.id === undefined || call.id === '' ? `call_${index}` : call.id,
      name,
      args: parseToolArgs(call.function?.arguments ?? ''),
    })
  })
  return out
}

function parseToolArgs(raw: string): Record<string, unknown> {
  if (raw === '') return {}
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { __unexpected: value }
  } catch {
    // 模型偶尔给出坏 JSON：交给 schema 校验报 INVALID_ARGS，而不是炸掉整轮。
    return { __parseError: raw }
  }
}

function normalizeContent(content: string | null | undefined): string {
  return content ?? ''
}

function isLocalEndpoint(baseUrl: string): boolean {
  return /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]/.test(baseUrl)
}

function backoffMs(attempt: number, error: unknown): number {
  if (error instanceof HarnessError && typeof error.details.retryAfter === 'number') {
    return Math.min(30_000, Math.max(0, error.details.retryAfter * 1_000))
  }
  return Math.min(8_000, 500 * 2 ** attempt + Math.floor(Math.random() * 250))
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new HarnessError('LLM_ABORTED', '模型请求已被取消'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new HarnessError('LLM_ABORTED', '模型请求已被取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** undici/fetch 的流式中断通常只留下 "terminated"；保留同类传输错误的重试语义。 */
function isTransportError(error: unknown): boolean {
  const parts: string[] = []
  if (error instanceof Error) {
    parts.push(error.message)
    if (error.cause instanceof Error) parts.push(error.cause.message)
  } else {
    parts.push(String(error))
  }
  return /terminated|premature close|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|other side closed|socket|fetch failed|HTTP2 request did not get a response/i.test(
    parts.join(' '),
  )
}
