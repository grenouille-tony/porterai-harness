/**
 * PorterAI Harness · 技能工具（渐进披露）
 *
 * 技能是"知识"，不是"代码"：加一个技能只要往目录里放一个带 frontmatter 的 SKILL.md。
 * 提示词里只放名字 + 一句话描述；模型需要细节时用这个工具取回完整正文。
 */

import { ToolFailure, stringArg, type ToolDefinition } from './types.js'

export const skillTool: ToolDefinition = {
  name: 'skill',
  description:
    '加载一个技能的完整内容。系统提示词里只列出了技能名与描述；' +
    '需要具体步骤/检查清单时，用这个工具按名字取回正文。',
  category: 'other',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '技能名（见系统提示词的技能列表）' },
    },
    required: ['name'],
    additionalProperties: false,
  },
  isConcurrencySafe: () => true,
  async execute(args, ctx) {
    const name = stringArg(args, 'name')
    const body = ctx.loadSkill?.(name)
    if (body === undefined) {
      const available = (ctx.skillNames ?? []).join(', ')
      throw new ToolFailure(
        'SKILL_NOT_FOUND',
        `未知技能: ${name}${available === '' ? '（当前没有技能）' : `（可用: ${available}）`}`,
        'SkillNotFoundError',
      )
    }
    return `# 技能：${name}\n\n${body}`
  },
}
