/**
 * PorterAI Harness · 向用户提问工具（ask_user_question）
 *
 * 模型不是全知：需要用户确认、在方案间选择、或缺少只有用户知道的信息时，
 * 停一轮直接问，比"猜着做"或"在最终回答里提一嘴"更可靠。
 *
 * 分工：
 *   - 本工具只做参数校验与结果解释；
 *   - 谁来问、等到什么时候、事件怎么落账，由 SessionRuntime 与 QuestionBroker 负责；
 *   - 没有通道（非交互、--json、daemon）或提问者是子代理时明确失败，不假装问过。
 */

import { ToolFailure, stringArg, type ToolDefinition } from './types.js'
import type { QuestionAnswer, QuestionItem, QuestionOption } from '../core/types.js'
import { PROMPT_ORDERS } from '../core/prompt.js'
import type { QuestionOutcome } from '../interaction/questions.js'

export const MAX_QUESTIONS = 5
export const MAX_OPTIONS = 6

/** 流水线预算比提问超时多留的余量：让工具先拿到 timeout 结果并回报清晰错误。 */
const TIMEOUT_GRACE_MS = 5_000

export interface AskUserToolOptions {
  /** 等用户回答的最长时间（毫秒）；默认 config.questionTimeoutMs */
  timeoutMs: number
}

const PROMPT_TEXT = [
  '向用户提问：',
  '- 只在需要用户确认、在方案间选择、或缺少只有用户知道的信息时用 ask_user_question；能自己查证的事实（文件在哪、当前行为如何）不要问，先查。',
  '- 问题要具体、可回答；一次最多 5 个问题，但只为真正需要的决策提问。有推荐选项就放第一个，并在 label 后加 "(Recommended)"。',
  '- 工具返回 {"answers":[{"id","selected","custom?"}]}。selected 为空且没有 custom 表示用户跳过：不要把跳过当成批准，按安全默认继续，或在最终回答中写清未决问题。',
  '- 返回 QUESTION_UNAVAILABLE 说明当前没有交互通道（非交互终端 / --json / daemon）：基于合理假设继续，并在最终回答里列出需要用户决定的事项。',
  '- 子代理不能直接问用户（DELEGATED_CALLER）：把未决问题写进最终结果，由父代理决定是否提问。',
].join('\n')

export function createAskUserQuestionTool(options: AskUserToolOptions): ToolDefinition {
  return {
    name: 'ask_user_question',
    description:
      '向用户提问以确认、选择或补充信息，等待回答后返回 JSON：{"answers":[{"id","selected","custom?"}]}。' +
      '只在用户拥有的选择、实质歧义或需要确认的破坏性操作时使用；能自己查证的事实不要问。' +
      '有推荐选项时放第一个并在 label 后加 "(Recommended)"。' +
      'selected 为空且没有 custom 表示用户跳过：不要把跳过当成批准。' +
      '没有交互通道时返回 QUESTION_UNAVAILABLE；子代理调用返回 DELEGATED_CALLER。',
    category: 'interaction',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: `要问用户的问题（1–${MAX_QUESTIONS} 个）`,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '本题的稳定 id；回答会按 id 回显' },
              question: { type: 'string', description: '要问用户的具体问题' },
              header: { type: 'string', description: '可选短标题，例如 "确认" 或 "选择方案"' },
              options: {
                type: 'array',
                description: '可选选项；有推荐项就放第一个并在 label 后加 "(Recommended)"',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: '用户看到的选项短标签' },
                    description: { type: 'string', description: '一句话说明取舍或影响' },
                  },
                  required: ['label'],
                  additionalProperties: false,
                },
              },
              multi_select: { type: 'boolean', description: '是否允许多选（默认 false）' },
            },
            required: ['id', 'question'],
            additionalProperties: false,
          },
        },
      },
      required: ['questions'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => false,
    timeoutMs: options.timeoutMs + TIMEOUT_GRACE_MS,
    promptSections: [
      {
        name: 'tool:ask_user',
        order: PROMPT_ORDERS.TOOL_ASK_USER,
        text: (ctx) => (ctx.tools.includes('ask_user_question') ? PROMPT_TEXT : ''),
      },
    ],
    async execute(args, ctx) {
      const questions = parseQuestions(args)
      if (ctx.askUser === undefined) {
        throw new ToolFailure(
          'DELEGATED_CALLER',
          '子代理不能直接向用户提问：把未决问题和建议写进最终结果，由父代理决定是否提问。',
          'DelegatedCallerError',
        )
      }
      const outcome = await ctx.askUser(questions, ctx.signal)
      return renderOutcome(outcome, options.timeoutMs, questions)
    },
  }
}

function parseQuestions(args: Record<string, unknown>): QuestionItem[] {
  const raw = args.questions
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ToolFailure('INVALID_ARGS', 'questions 必须是非空数组', 'InvalidArgsError')
  }
  if (raw.length > MAX_QUESTIONS) {
    throw new ToolFailure('INVALID_ARGS', `一次最多提问 ${MAX_QUESTIONS} 个问题（收到 ${raw.length} 个）`, 'InvalidArgsError')
  }
  const seenIds = new Set<string>()
  const questions: QuestionItem[] = []
  for (const [index, item] of raw.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new ToolFailure('INVALID_ARGS', `questions[${index}] 必须是对象`, 'InvalidArgsError')
    }
    const record = item as Record<string, unknown>
    const id = stringArg(record, 'id').trim()
    if (id === '') throw new ToolFailure('INVALID_ARGS', `questions[${index}].id 不能为空`, 'InvalidArgsError')
    if (seenIds.has(id)) {
      throw new ToolFailure('INVALID_ARGS', `questions[${index}].id 重复: ${id}`, 'InvalidArgsError')
    }
    seenIds.add(id)
    const question = stringArg(record, 'question').trim()
    if (question === '') {
      throw new ToolFailure('INVALID_ARGS', `questions[${index}].question 不能为空`, 'InvalidArgsError')
    }
    const header = readOptionalText(record.header, `questions[${index}].header`)
    const options = parseOptions(record.options, index)
    const multiSelect = record.multi_select
    if (multiSelect !== undefined && typeof multiSelect !== 'boolean') {
      throw new ToolFailure('INVALID_ARGS', `questions[${index}].multi_select 必须是布尔值`, 'InvalidArgsError')
    }
    if (multiSelect === true && options === undefined) {
      throw new ToolFailure(
        'INVALID_ARGS',
        `questions[${index}].multi_select=true 需要同时提供 options`,
        'InvalidArgsError',
      )
    }
    questions.push({
      id,
      question,
      ...(header === undefined ? {} : { header }),
      ...(options === undefined ? {} : { options }),
      ...(multiSelect === true ? { multiSelect: true } : {}),
    })
  }
  return questions
}

function parseOptions(raw: unknown, questionIndex: number): QuestionOption[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ToolFailure('INVALID_ARGS', `questions[${questionIndex}].options 必须是非空数组`, 'InvalidArgsError')
  }
  if (raw.length > MAX_OPTIONS) {
    throw new ToolFailure(
      'INVALID_ARGS',
      `questions[${questionIndex}].options 最多 ${MAX_OPTIONS} 项（收到 ${raw.length} 项）`,
      'InvalidArgsError',
    )
  }
  const seenLabels = new Set<string>()
  const options: QuestionOption[] = []
  for (const [optionIndex, item] of raw.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new ToolFailure(
        'INVALID_ARGS',
        `questions[${questionIndex}].options[${optionIndex}] 必须是对象`,
        'InvalidArgsError',
      )
    }
    const record = item as Record<string, unknown>
    const label = stringArg(record, 'label').trim()
    if (label === '') {
      throw new ToolFailure(
        'INVALID_ARGS',
        `questions[${questionIndex}].options[${optionIndex}].label 不能为空`,
        'InvalidArgsError',
      )
    }
    if (seenLabels.has(label)) {
      throw new ToolFailure(
        'INVALID_ARGS',
        `questions[${questionIndex}].options 的 label 重复: ${label}`,
        'InvalidArgsError',
      )
    }
    seenLabels.add(label)
    const description = readOptionalText(
      record.description,
      `questions[${questionIndex}].options[${optionIndex}].description`,
    )
    options.push({ label, ...(description === undefined ? {} : { description }) })
  }
  return options
}

function readOptionalText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new ToolFailure('INVALID_ARGS', `${label} 必须是字符串`, 'InvalidArgsError')
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function renderOutcome(
  outcome: QuestionOutcome,
  timeoutMs: number,
  questions: readonly QuestionItem[],
): string | { content: string; metadata?: Record<string, unknown> } {
  switch (outcome.kind) {
    case 'answered': {
      const byId = new Map((outcome.answers ?? []).map((answer) => [answer.id, answer]))
      // 未回复的问题补成"跳过"，让模型看到完整一组答案。
      const answers: QuestionAnswer[] = questions.map((question) => {
        const answer = byId.get(question.id)
        if (answer === undefined) return { id: question.id, selected: [] }
        const selected = Array.isArray(answer.selected) ? answer.selected.filter((item) => typeof item === 'string') : []
        const custom = typeof answer.custom === 'string' && answer.custom.trim() !== '' ? answer.custom.trim() : undefined
        return { id: question.id, selected, ...(custom === undefined ? {} : { custom }) }
      })
      return {
        content: JSON.stringify({ answers }, null, 2),
        metadata: {
          outcome: outcome.kind,
          by: outcome.by ?? 'user',
          questions: questions.map((question) => question.id),
          answers,
        },
      }
    }
    case 'unavailable':
      throw new ToolFailure(
        'QUESTION_UNAVAILABLE',
        '当前环境没有向用户提问的通道（非交互终端 / --json / daemon）：请基于合理假设继续，并在最终回答中写清需要用户决定的问题。',
        'QuestionUnavailableError',
      )
    case 'channel-error':
      throw new ToolFailure(
        'QUESTION_UNAVAILABLE',
        '提问通道出错，问题没有送达用户：请基于合理假设继续，并在最终回答中写清未决问题。',
        'QuestionUnavailableError',
      )
    case 'timeout':
      throw new ToolFailure(
        'QUESTION_TIMEOUT',
        `用户超过 ${Math.round(timeoutMs / 1000)} 秒没有回答。不要反复重问：基于安全默认继续，或在最终回答中说明未决问题。`,
        'QuestionTimeoutError',
      )
    case 'cancelled':
    case 'shutdown':
      throw new ToolFailure(
        'QUESTION_CANCELLED',
        '提问在用户回答前被取消（运行被中断或服务关闭）。',
        'QuestionCancelledError',
      )
  }
}
