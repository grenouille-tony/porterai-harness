/**
 * PorterAI Harness · 系统提示词：分段组装
 *
 * 每段提示词是一个带 `name` 与 `order` 的贡献，按 order 升序拼接，同名注册直接抛错。
 * 好处：可枚举、可测试、可按环境求值、插件能加段落而不用改主程序。
 *
 * 注意 system prompt 要**稳定**（命中前缀缓存），会变的东西（时间、文件数）放在
 * 运行时上下文里，作为可替换的 user 消息（core/context.ts）。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { SandboxMode } from '../security/sandbox.js'

export interface PromptSkill {
  name: string
  description: string
}

export interface LoadedInstruction {
  file: string
  text: string
}

export interface PromptContext {
  workspace: string
  sandbox: SandboxMode
  approval: string
  model: string
  platform: string
  tools: readonly string[]
  plugins?: readonly string[]
  skills?: readonly PromptSkill[]
  instructions?: readonly LoadedInstruction[]
  /** 显式注入的额外段落（插件、部署方） */
  extra?: readonly { name: string; text: string }[]
}

export interface PromptSection {
  /** 唯一名字：同名注册是 bug，直接抛错 */
  name: string
  /** 升序拼接；order 相同时按名字排序，保证输出稳定 */
  order: number
  text: string | ((ctx: PromptContext) => string)
}

export interface AssembledSection {
  name: string
  order: number
  chars: number
}

export interface Assembly {
  text: string
  sections: AssembledSection[]
}

const INSTRUCTION_MAX_CHARS = 8_000
const INSTRUCTION_TOTAL_MAX = 16_000

interface InstructionCacheEntry {
  key: string
  text: string
}
const instructionCache = new Map<string, InstructionCacheEntry>()

/**
 * 读取工作目录里的项目说明（PORTERAI.md / AGENTS.md）。
 * 这是"给 agent 的 README"：团队约定、构建命令、禁区，写在这里就不用每次重复。
 * 带 mtime/size 缓存，文件改了下一次组装就会生效。
 */
export function loadInstructions(workspace: string, files: readonly string[]): LoadedInstruction[] {
  const loaded: LoadedInstruction[] = []
  let total = 0
  for (const file of files) {
    const path = join(workspace, file)
    if (!existsSync(path)) continue
    try {
      const info = statSync(path)
      if (!info.isFile()) continue
      const key = `${info.mtimeMs}:${info.size}`
      let entry = instructionCache.get(path)
      if (entry === undefined || entry.key !== key) {
        const raw = readFileSync(path, 'utf8').trim()
        entry = { key, text: raw.length > INSTRUCTION_MAX_CHARS ? `${raw.slice(0, INSTRUCTION_MAX_CHARS)}\n…（已截断）` : raw }
        instructionCache.set(path, entry)
      }
      if (entry.text === '') continue
      const remaining = INSTRUCTION_TOTAL_MAX - total
      if (remaining <= 0) break
      const text = entry.text.length > remaining ? `${entry.text.slice(0, remaining)}\n…（已截断）` : entry.text
      loaded.push({ file, text })
      total += text.length
    } catch {
      // 读不了就跳过：项目说明永远不该让 agent 启动失败。
    }
  }
  return loaded
}

export function defaultSections(): PromptSection[] {
  return [
    {
      name: 'identity',
      order: 0,
      text: [
        '你是 PorterAI Harness 驱动的本地 AI 工程师。你在用户的工作目录里工作，能读写文件、执行命令、',
        '调用外部工具（MCP）、派发子代理，并把每一步都记录进可审计的会话日志。',
        '',
        '工作方式：先观察再行动；用证据说话；有副作用之前先确认；完成后给结论与可验证的下一步。',
      ].join('\n'),
    },
    {
      name: 'environment',
      order: 10,
      text: (ctx) =>
        [
          `工作目录：${ctx.workspace}`,
          `运行平台：${ctx.platform}`,
          `模型：${ctx.model}`,
          `沙箱：${ctx.sandbox}（workspace-write 只能改工作目录；read-only 不允许写入）`,
          `审批模式：${ctx.approval}`,
          `已加载插件：${ctx.plugins === undefined || ctx.plugins.length === 0 ? '（无）' : ctx.plugins.join(', ')}`,
        ].join('\n'),
    },
    {
      name: 'instructions',
      order: 20,
      text: (ctx) => {
        const instructions = ctx.instructions ?? []
        if (instructions.length === 0) return ''
        return [
          '项目说明（来自工作目录，优先级高于你的默认习惯，但低于用户的直接指令）：',
          ...instructions.map((item) => `--- ${item.file} ---\n${item.text}`),
        ].join('\n\n')
      },
    },
    {
      name: 'tools',
      order: 30,
      text: (ctx) => `当前可用工具（完整参数见 API 的 tools 字段）：${ctx.tools.join(', ')}。`,
    },
    {
      name: 'skills',
      order: 35,
      // 技能只放摘要：几十个技能也就几百 token，正文在需要时才用 skill 工具取。
      text: (ctx) => {
        const skills = ctx.skills ?? []
        if (skills.length === 0) return ''
        return [
          '可用技能（需要具体步骤/清单时，用 skill 工具按名字加载完整正文）：',
          ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
        ].join('\n')
      },
    },
    {
      name: 'policy',
      order: 40,
      text: [
        '硬规则：',
        '1. 修改文件前必须先 read_file 该路径；文件不存在也先读一次（表示确认不存在）。',
        '2. 优先用专用工具（read_file / list_dir / glob / grep / edit_file / write_file）而不是 shell 做文件操作。',
        '3. 只能使用工作目录内的路径；越界会被沙箱拒绝。',
        '4. 工具错误带错误码（INVALID_ARGS / FS_NOT_OBSERVED / FS_STALE_VERSION / DENIED_BY_POLICY /',
        '   APPROVAL_REQUIRED / TOOL_TIMEOUT / MCP_ERROR），按提示修正，不要重复同一个失败调用。',
        '5. 结果提示"已落盘"时，需要细节再用 read_file / grep 读回给出的路径。',
        '6. 历史里出现"更早对话的摘要"时，那是真实的压缩结果，可以据此继续；不要假装看过被压缩的原文。',
        '7. 多步任务先用 todo_write 列计划，并在阶段推进时更新状态。',
        '8. 绝不在输出、文件或命令里暴露密钥；不要读取 .env、凭据文件或私钥（除非用户明确要求且已批准）。',
        '9. 不要声称做了没做的事；没有验证的结果要明确说"未验证"。',
        '10. 完成后用简洁中文说明：做了什么、证据（文件/命令/输出）、结论、下一步建议。',
      ].join('\n'),
    },
  ]
}

export class PromptAssembler {
  private readonly sections: readonly PromptSection[]

  constructor(sections: readonly PromptSection[]) {
    const names = new Set<string>()
    for (const section of sections) {
      if (names.has(section.name)) throw new Error(`提示词段落重名: ${section.name}`)
      names.add(section.name)
    }
    this.sections = sections
  }

  get sectionNames(): string[] {
    return this.sections.map((section) => section.name)
  }

  /**
   * 组装一次。空段落被丢弃（插件可以"这次不贡献任何内容"）。
   * 同一批 section + context 永远得到同一段文本：可做快照测试。
   */
  assemble(ctx: PromptContext): Assembly {
    const extra = (ctx.extra ?? []).map((section, index) => ({
      name: section.name,
      order: 100 + index,
      text: section.text.trim(),
    }))
    const resolved = [...this.sections, ...extra]
      .map((section) => ({
        name: section.name,
        order: section.order,
        text: (typeof section.text === 'function' ? section.text(ctx) : section.text).trim(),
      }))
      .filter((section) => section.text !== '')
      .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    return {
      text: resolved.map((section) => section.text).join('\n\n'),
      sections: resolved.map((section) => ({
        name: section.name,
        order: section.order,
        chars: section.text.length,
      })),
    }
  }
}
