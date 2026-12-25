/**
 * PorterAI Harness · token 估算
 *
 * 不引入 tokenizer 依赖（体积/构建复杂度不值），用保守的启发式：
 *   - ASCII 约 4 字符 / token；
 *   - CJK 与其它非 ASCII 约 1 字符 / token（宁可高估）。
 *
 * 这个数字只用于**触发压缩**与 UI 展示，不用于计费；真实 usage 以模型返回为准。
 */

import type { Message } from './types.js'

export function estimateTokens(text: string): number {
  let ascii = 0
  let wide = 0
  for (const char of text) {
    if (char.codePointAt(0)! < 128) ascii += 1
    else wide += 1
  }
  return Math.ceil(ascii / 4) + wide
}

export function estimateMessageTokens(message: Message): number {
  let total = estimateTokens(message.text) + 4
  for (const call of message.toolCalls ?? []) {
    total += estimateTokens(JSON.stringify(call.args)) + estimateTokens(call.name) + 8
  }
  // 图片不计 base64 文本长度，按每张约 765 token 的保守值估算。
  total += (message.images?.length ?? 0) * 765
  return total
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let total = 0
  for (const message of messages) total += estimateMessageTokens(message)
  return total
}
