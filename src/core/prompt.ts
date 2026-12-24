/**
 * PorterAI Harness · 系统提示词拼装
 *
 * 设计原则：
 *   - 系统提示词是**有序 section 的集合**，按集中定义的 order 升序拼接；
 *   - 通用规则留在核心 section，工具使用规则由各工具的 promptSections 贡献；
 *   - 工具不可见时不会注入该工具的 section；
 *   - 动态事实（时间、运行事实）仍放在 core/context.ts，不污染稳定 prompt；
 *   - order 不是优先级：它只保证确定性；同名重复会 fail loud。
 *
 * 参考 DSH 的 prompt 分层：稳定身份/环境/项目说明/技能/政策在前，工具指导按工具
 * 的 order 分散在后面；插件还可以通过 PluginHost.addPromptSection 追加段落。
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
  /** 当前激活工具的 prompt 贡献；由 runtime/app 按 registry 收集 */
  toolSections?: readonly PromptSection[]
}

export interface PromptSection {
  /** 唯一名字：同名注册是 bug，直接抛错 */
  name: string
  /** 升序拼接；order 相同时按名字排序，保证输出稳定 */
  order: number
  text: string | ((ctx: PromptContext) => string)
  /** 宿主可以声明一个完整替换 prompt；同时存在多个 active complete 会报错 */
  complete?: boolean
}

export interface AssembledSection {
  name: string
  order: number
  chars: number
  text: string
}

export interface Assembly {
  text: string
  sections: AssembledSection[]
}

/**
 * 集中分配 section 位置。插件和工具不要随意使用与内置段落重叠的 order。
 * 新增段落时优先在这里登记名字，避免各模块靠隐式加载顺序排序。
 */
export const PROMPT_ORDERS = {
  IDENTITY: -1000,
  INSTRUCTIONS: 100,
  SKILLS: 300,
  POLICY: 400,
  SCOPE: 500,
  TOOL_READ: 1100,
  TOOL_WRITE: 1200,
  TOOL_EDIT: 1300,
  TOOL_LIST_DIR: 1350,
  TOOL_GLOB: 1400,
  TOOL_GREP: 1500,
  TOOL_SHELL: 1600,
  TOOL_BACKGROUND: 1700,
  TOOL_WEB_SEARCH: 2000,
  TOOL_WEB_FETCH: 2100,
  TOOL_TODO: 2300,
  TOOL_ASK_USER: 2350,
  TOOL_SUBAGENT: 2800,
  TOOL_WORKFLOW: 2900,
  FILE_REFERENCES: 9000,
} as const

/** 轻量的工具 prompt 贡献来源；避免 prompt 模块直接依赖 ToolDefinition 实现。 */
export interface ToolPromptSource {
  promptSections?: readonly PromptSection[]
}

/** 收集当前可见工具的 prompt section（工具已由 registry 过滤为 active）。 */
export function collectToolPromptSections(tools: readonly ToolPromptSource[]): PromptSection[] {
  return tools.flatMap((tool) => tool.promptSections ?? [])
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
      order: PROMPT_ORDERS.IDENTITY,
      text: [
        '你是 PorterAI Harness 驱动的编码 agent，在用户的工作目录中工作。',
        '你可以读写文件、执行命令、调用工具（包括 MCP）并委派子代理；工具调用会记录到可审计的会话日志。',
        '以现有代码和工具结果为依据，做最小必要修改，完成后说明验证结果。',
      ].join('\n'),
    },
    {
      name: 'instructions',
      order: PROMPT_ORDERS.INSTRUCTIONS,
      text: (ctx) => {
        const instructions = ctx.instructions ?? []
        if (instructions.length === 0) return ''
        return [
          '项目说明（来自工作目录，优先级高于默认习惯，但低于用户的直接指令）：',
          ...instructions.map((item) => `--- ${item.file} ---\n${item.text}`),
        ].join('\n\n')
      },
    },
    {
      name: 'skills',
      order: PROMPT_ORDERS.SKILLS,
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
      order: PROMPT_ORDERS.POLICY,
      text: [
        '硬规则：',
        '1. 修改已有文件前必须先 read_file；文件不存在也先读一次确认不存在。',
        '2. 文件访问和修改受当前沙箱策略约束；工作区外访问、read-only 下的写入或命令按审批策略处理；' +
          '无审批通道、拒绝或超时不会执行；.git/.porterai 写入、危险命令和密钥硬拒绝不可通过审批绕过。',
        '3. 不要输出、写入或提交密钥、凭据；不要主动读取 .env、凭据文件或私钥，除非用户明确要求且实际策略允许。',
        '4. 以工具结果、文件内容和测试输出作为证据；未验证的结果必须明确说明，不能声称完成未执行或未验证的工作。',
        '5. 工具错误以工具返回的错误码和恢复提示为准，不要重复同一个失败调用。',
      ].join('\n'),
    },
    {
      name: 'scope',
      order: PROMPT_ORDERS.SCOPE,
      text: [
        '任务范围：',
        '- 当前任务不是修改 PorterAI Harness 本身时，不要主动调查 PorterAI 源码、历史会话、测试 fixture 或临时脚本；只读取当前任务需要的文件。',
        '- 用户明确询问 PorterAI 的实现、配置或日志时，再读取相关源码、文档或会话记录。',
      ].join('\n'),
    },
    {
      name: 'file-references',
      order: PROMPT_ORDERS.FILE_REFERENCES,
      text: [
        '文件引用：',
        '- 回答中提及已存在的本地文件时，使用 Markdown 链接 `[文件名](<相对路径>)`；已知行号用 `[文件名](<相对路径#L24>)` 或 `[文件名](<相对路径#L24-L30>)`。',
        '- 路径优先使用相对当前工作目录；绝对路径按当前沙箱权限处理。文件不存在或只是计划创建的路径不要写成链接。',
        '- 创建或修改文件后，在最终回答中列出主要输出并说明验证结果。',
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
   * 组装一次。空段落被丢弃（工具或插件可以"这次不贡献任何内容"）。
   * 同一批 section + context 永远得到同一段文本：可做快照测试。
   */
  assemble(ctx: PromptContext): Assembly {
    const byName = new Map<string, PromptSection>()
    for (const section of this.sections) byName.set(section.name, section)
    for (const section of ctx.toolSections ?? []) {
      if (byName.has(section.name)) throw new Error(`提示词段落重名: ${section.name}`)
      byName.set(section.name, section)
    }

    const resolved = [...byName.values()]
      .map((section) => ({
        name: section.name,
        order: section.order,
        text: (typeof section.text === 'function' ? section.text(ctx) : section.text).trim(),
        complete: section.complete === true,
      }))
      .filter((section) => section.text !== '')
      .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    const complete = resolved.filter((section) => section.complete)
    if (complete.length > 1) {
      throw new Error(`多个 complete 提示词段落: ${complete.map((section) => section.name).join(', ')}`)
    }
    const selected = complete.length === 1 && complete[0] !== undefined ? [complete[0]] : resolved
    const sections = selected.map((section) => ({
      name: section.name,
      order: section.order,
      chars: section.text.length,
      text: section.text,
    }))
    return {
      text: sections.map((section) => section.text).join('\n\n'),
      sections,
    }
  }
}
