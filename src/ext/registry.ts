/**
 * PorterAI Harness · 能力注册表
 *
 * 核心思想：工具、提示词段落、策略都应该是**注册出来的**，不是写死在主程序里。
 * 注册返回一个 disposer（卸载即撤销）；重名直接报错——同名工具是 bug，不是"后者覆盖前者"。
 *
 * 每个工具都带来源（builtin / plugin / mcp / multi），`porterai capabilities` 能一眼看到
 * "这个能力从哪来"，这对排障与演示都很重要。
 */

import type { ToolDefinition } from '../tools/types.js'
import type { PromptSection } from '../core/prompt.js'
import type { PostHook, PreHook } from '../core/pipeline.js'

export type ToolSource = 'builtin' | 'plugin' | 'mcp' | 'multi'

export interface ToolEntry {
  tool: ToolDefinition
  source: ToolSource
  /** 谁贡献的：插件名 / MCP server 名 / 模块名 */
  origin?: string
}

export class ToolRegistry {
  private readonly byName = new Map<string, ToolEntry>()

  register(entry: ToolEntry): () => void {
    if (this.byName.has(entry.tool.name)) {
      const existing = this.byName.get(entry.tool.name)
      throw new Error(
        `工具重名: ${entry.tool.name}（已由 ${existing?.origin ?? existing?.source ?? 'unknown'} 注册）`,
      )
    }
    this.byName.set(entry.tool.name, entry)
    return () => {
      if (this.byName.get(entry.tool.name) === entry) this.byName.delete(entry.tool.name)
    }
  }

  has(name: string): boolean {
    return this.byName.has(name)
  }

  get(name: string): ToolEntry | undefined {
    return this.byName.get(name)
  }

  entries(): readonly ToolEntry[] {
    return [...this.byName.values()]
  }

  tools(): ToolDefinition[] {
    return this.entries().map((entry) => entry.tool)
  }

  names(): string[] {
    return this.entries().map((entry) => entry.tool.name)
  }

  /** 会话级注册表：复制基础能力，再挂本会话的动态工具（子代理/工作流）。 */
  clone(): ToolRegistry {
    const registry = new ToolRegistry()
    for (const entry of this.byName.values()) registry.byName.set(entry.tool.name, entry)
    return registry
  }
}

/** 插件可用的注册面。只暴露"能加什么"，不暴露内部数据结构。 */
export interface PluginHost {
  readonly configDir: string
  readonly workspace: string
  readonly tools: ToolRegistry
  readonly preHooks: PreHook[]
  readonly postHooks: PostHook[]
  readonly promptSections: PromptSection[]
  readonly skillDirs: string[]
  registerTool(tool: ToolDefinition, origin?: string): () => void
  addPreHook(hook: PreHook): void
  addPostHook(hook: PostHook): void
  addPromptSection(section: PromptSection): void
  addSkillDir(dir: string): void
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
}

export interface PluginModule {
  name: string
  version?: string
  description?: string
  apply(host: PluginHost): void | Promise<void>
}
