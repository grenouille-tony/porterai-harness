/**
 * PorterAI Harness · 计划工具（todo_write）
 *
 * 长任务最大的失败模式不是"不会做"，而是"做着做着忘了还剩什么"。
 * todo_write 让模型把计划显式写下来；循环会把每次变化记成 `todo/updated` 事件，
 * UI 能实时显示进度，审计也能看到"计划 vs. 实际"。
 */

import { ToolFailure, type ToolDefinition } from './types.js'

export const todoWriteTool: ToolDefinition = {
  name: 'todo_write',
  description:
    '创建或更新任务计划。多步任务开始前先列计划；每完成一步就把对应项标为 completed。' +
    '整块替换语义：每次传入完整列表。状态只能是 pending / in_progress / completed。',
  category: 'plan',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        description: '完整计划（最多 50 项）',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '稳定 id，例如 "1"' },
            content: { type: 'string', description: '这一步要做什么' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed'],
              description: '状态',
            },
          },
          required: ['content', 'status'],
          additionalProperties: false,
        },
      },
    },
    required: ['todos'],
    additionalProperties: false,
  },
  isConcurrencySafe: () => false,
  async execute(args, ctx) {
    try {
      const todos = ctx.todos.set(args.todos)
      const done = todos.filter((item) => item.status === 'completed').length
      return `计划已更新：${todos.length} 项，完成 ${done} 项。\n${todos
        .map((item) => `${item.status === 'completed' ? '[x]' : item.status === 'in_progress' ? '[>]' : '[ ]'} ${item.id} ${item.content}`)
        .join('\n')}`
    } catch (error) {
      throw new ToolFailure(
        'INVALID_ARGS',
        `todo_write: ${error instanceof Error ? error.message : String(error)}`,
        'InvalidArgsError',
      )
    }
  },
}
