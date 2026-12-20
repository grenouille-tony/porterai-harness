/**
 * PorterAI Harness · 目标工具（update_goal）
 *
 * 目标续跑的关键不是"再跑一轮"，而是**模型能显式结束或报告受阻**。
 * 没有这个工具，goal 驱动只能靠轮数上限猜；有了它，"完成/缺什么"会写进目标历史。
 */

import { ToolFailure, stringArg, type ToolDefinition } from '../tools/types.js'

export const updateGoalTool: ToolDefinition = {
  name: 'update_goal',
  description:
    '更新当前目标的状态。任务真正完成时标记 complete；缺外部条件时标记 blocked 并写清缺什么；' +
    '需要人决策时标记 paused。只有 active 目标会自动续跑。',
  category: 'plan',
  parameters: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['active', 'paused', 'blocked', 'complete'], description: '新状态' },
      note: { type: 'string', description: '可选说明（blocked 时必须写清缺什么）' },
    },
    required: ['status'],
    additionalProperties: false,
  },
  isConcurrencySafe: () => false,
  async execute(args, ctx) {
    if (ctx.goal === undefined) {
      throw new ToolFailure(
        'NO_ACTIVE_GOAL',
        '当前没有活动目标（update_goal 只在 `porterai goal run` 等目标驱动的会话里可用）。',
        'GoalError',
      )
    }
    const status = stringArg(args, 'status')
    if (status !== 'active' && status !== 'paused' && status !== 'blocked' && status !== 'complete') {
      throw new ToolFailure('INVALID_ARGS', `status 非法: ${status}`, 'InvalidArgsError')
    }
    const note = typeof args.note === 'string' && args.note.trim() !== '' ? args.note.trim() : undefined
    if (status === 'blocked' && note === undefined) {
      throw new ToolFailure('INVALID_ARGS', '标记 blocked 时必须提供 note（写清缺什么）', 'InvalidArgsError')
    }
    ctx.goal.update(status, note)
    return `目标 ${ctx.goal.id} 已更新为 ${status}${note === undefined ? '' : `：${note}`}`
  },
}
