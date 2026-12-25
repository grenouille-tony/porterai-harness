/**
 * PorterAI Harness · 运行时上下文
 *
 * 系统提示词是"我是谁"，上下文是"此刻是什么情况"。
 * 上下文都是 user-role 消息，避免污染稳定的系统提示词：
 *   - 运行事实（工作目录、沙箱/审批模式、模型、平台）：只在内容变化时追加新快照；
 *   - 项目说明与技能目录：只在内容变化时追加最新快照；
 *   - 时间采样（turn/step/时间戳/采样间隔）：按刷新间隔追加，默认 10 分钟一次，不每步注入。
 * 全都只追加，不改写历史前缀；压缩遮蔽后由循环重新注入稳定的快照。
 */

import type { LoadedInstruction, PromptSkill } from './prompt.js'

export interface RuntimeFacts {
  workspace: string
  sandbox: string
  approval?: string
  model?: string
  platform?: string
}

export interface TimeFacts {
  turn: number
  step: number
}

const DEFAULT_TIME_REFRESH_MS = 10 * 60 * 1000

/** 项目说明被清空时用于覆盖旧快照的上下文文本。 */
export const NO_INSTRUCTIONS_CONTEXT = '项目说明：当前没有工作区说明文件；此前的项目说明作废。'

/** 技能目录被清空时用于覆盖旧快照的上下文文本。 */
export const NO_SKILLS_CONTEXT = '可用技能：当前没有可用技能；此前的技能目录作废。'

/** 把工作区项目说明渲染成模型可见上下文；没有说明时返回 undefined。 */
export function renderInstructionsContext(instructions: readonly LoadedInstruction[]): string | undefined {
  if (instructions.length === 0) return undefined
  return [
    '项目说明（来自工作目录，优先级高于默认习惯，但低于用户的直接指令；若与更早说明冲突，以本消息为准）：',
    ...instructions.map((item) => `--- ${item.file} ---\n${item.text}`),
  ].join('\n\n')
}

/** 把可用技能摘要渲染成模型可见上下文；没有技能时返回 undefined。 */
export function renderSkillsContext(skills: readonly PromptSkill[]): string | undefined {
  if (skills.length === 0) return undefined
  return [
    '可用技能（本目录覆盖更早的技能目录；需要具体步骤/清单时，用 skill 工具按名字加载完整正文）：',
    ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
  ].join('\n')
}

export class RuntimeContext {
  render(facts: RuntimeFacts): string {
    return [
      'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
      `工作目录：${facts.workspace}`,
      `沙箱：${facts.sandbox}`,
      ...(facts.approval === undefined ? [] : [`审批模式：${facts.approval}`]),
      ...(facts.model === undefined ? [] : [`模型：${facts.model}`]),
      ...(facts.platform === undefined ? [] : [`运行平台：${facts.platform}`]),
    ].join('\n')
  }
}

/**
 * 时间上下文。首次注入，之后距离上次注入超过 refreshIntervalMs 才再次注入；
 * 传 0 表示每次采样都注入（测试或需要严格时钟时使用）。
 */
export class TimeContext {
  private lastSampledAt?: number

  constructor(private readonly refreshIntervalMs = DEFAULT_TIME_REFRESH_MS) {}

  /** 会话重开/应用重启后恢复上次采样时间；已有内存采样状态时不覆盖。 */
  seed(timestamp: number | undefined): void {
    if (this.lastSampledAt !== undefined) return
    if (timestamp !== undefined && Number.isFinite(timestamp)) this.lastSampledAt = timestamp
  }

  /** 到刷新间隔时返回一条采样文本；否则返回 undefined，不进入历史。 */
  render(facts: TimeFacts, now: number = Date.now()): string | undefined {
    if (
      this.refreshIntervalMs > 0 &&
      this.lastSampledAt !== undefined &&
      now >= this.lastSampledAt &&
      now - this.lastSampledAt < this.refreshIntervalMs
    ) {
      return undefined
    }
    const elapsed =
      this.lastSampledAt === undefined
        ? '这是本次会话的第一次采样'
        : `${Math.max(0, now - this.lastSampledAt)}ms`
    this.lastSampledAt = now
    return [
      `Time sampled while preparing turn ${facts.turn}, step ${facts.step}: ${new Date(now).toISOString()}`,
      `Elapsed since the preceding sample: ${elapsed}`,
    ].join('\n')
  }
}
