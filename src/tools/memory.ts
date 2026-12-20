/**
 * PorterAI Harness · 跨会话记忆工具
 *
 * 记忆不是"让模型记住"，而是**检索证据**：返回带会话 id 与原文片段的命中项，
 * 让模型引用而不是凭印象复述。索引由 longrun/memory.ts 维护。
 */

import { ToolFailure, numberArg, stringArg, type ToolDefinition } from './types.js'

export const memorySearchTool: ToolDefinition = {
  name: 'memory_search',
  description:
    '在历史会话里检索与关键词相关的**证据片段**（带会话 id）。' +
    '用于回答"上次我们怎么定的"这类问题；引用时请标出 sessionId。',
  category: 'memory',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '关键词或短语' },
      limit: { type: 'integer', description: '最多返回多少条（默认 5，最多 20）', minimum: 1, maximum: 20 },
    },
    required: ['query'],
    additionalProperties: false,
  },
  isConcurrencySafe: () => true,
  async execute(args, ctx) {
    if (ctx.memory === undefined) {
      throw new ToolFailure('MEMORY_DISABLED', '记忆功能已关闭（config.memory.enabled=false）', 'MemoryError')
    }
    const query = stringArg(args, 'query')
    const limit = Math.min(20, Math.max(1, args.limit === undefined ? 5 : numberArg(args, 'limit')))
    const hits = ctx.memory.search(query, limit)
    if (hits.length === 0) return `没有找到与 ${JSON.stringify(query)} 相关的历史片段。`
    return hits
      .map((hit) => `[${hit.sessionId}/${hit.role}] ${hit.snippet}`)
      .join('\n---\n')
  },
}
