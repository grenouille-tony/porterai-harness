/**
 * PorterAI Harness · 离线/脚本化适配器
 *
 * 价值不是"假装有模型"，而是让**循环、工具、错误处理、UI、测试**都能在没有 API key
 * 的情况下被验证，并且可复现（同样的脚本 → 同样的会话日志）。
 *
 * - `createScriptedAdapter`：按顺序返回预置响应；
 * - `createDynamicAdapter`：按请求内容决定响应（测试"恢复后历史真的带上了"）；
 * - `createMockAdapter`：`--mock` 用的兜底，明确告诉用户这是离线模式。
 */

import type { LlmAdapter, LlmRequest, LlmResponse } from './adapter.js'
import type { ToolCall } from '../core/types.js'

export type Responder = (request: LlmRequest) => LlmResponse | Promise<LlmResponse>

export interface ScriptedAdapterOptions {
  /** 流式回调时的切片大小（默认 24 字符） */
  chunkSize?: number
  /** 每次调用之间的人为延迟，用于演示流式（测试里设 0） */
  delayMs?: number
}

export function createScriptedAdapter(
  script: readonly LlmResponse[],
  options: ScriptedAdapterOptions = {},
): LlmAdapter {
  let index = 0
  return {
    id: 'scripted',
    name: 'scripted',
    async call(request, callOptions = {}): Promise<LlmResponse> {
      const next = script[index] ?? { text: '（脚本已用完，循环应当结束）', toolCalls: [] }
      index += 1
      await emit(next.text, callOptions.onTextDelta, options)
      return next
    },
  }
}

export function createDynamicAdapter(
  name: string,
  respond: Responder,
  options: ScriptedAdapterOptions = {},
): LlmAdapter {
  return {
    id: name,
    name,
    async call(request, callOptions = {}): Promise<LlmResponse> {
      const response = await respond(request)
      await emit(response.text, callOptions.onTextDelta, options)
      return response
    },
  }
}

/** `--mock`：不调用网络，给出明确的离线说明与 echo，便于验证管道是否通。 */
export function createMockAdapter(): LlmAdapter {
  return createDynamicAdapter('mock', (request) => {
    const lastUser = [...request.messages]
      .reverse()
      .find((message) => message.role === 'user' && !message.text.startsWith('Time sampled while'))
    const task = (lastUser?.text ?? '').replace(/\s+/g, ' ').slice(0, 160)
    return {
      text:
        '（离线 mock 模式）管道已跑通，但没有调用真实模型。\n' +
        `收到的任务：${task || '（空）'}\n\n` +
        '要获得真实回答：设置 DEEPSEEK_API_KEY 后去掉 --mock；或运行 `porterai demo` 看完整能力演示。',
      toolCalls: [],
      usage: { input: 0, output: 0 },
      model: 'mock',
    }
  })
}

/** 供 demo 使用的工具调用脚本构造器。 */
export function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, args }
}

async function emit(
  text: string,
  onDelta: ((delta: string) => void) | undefined,
  options: ScriptedAdapterOptions,
): Promise<void> {
  if (onDelta === undefined || text === '') return
  const size = options.chunkSize ?? 24
  for (let index = 0; index < text.length; index += size) {
    onDelta(text.slice(index, index + size))
    if ((options.delayMs ?? 0) > 0) await new Promise((resolve) => setTimeout(resolve, options.delayMs))
  }
}
