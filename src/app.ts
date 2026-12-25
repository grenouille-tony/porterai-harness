/**
 * PorterAI Harness · 组合根
 *
 * 一个函数回答"这个 agent 现在有什么能力"：
 *   读配置 → 建注册表 → 挂内置工具 → 加载插件 → 发现技能 → 连 MCP → 建记忆索引。
 *
 * 主程序（CLI/Server/Daemon）只调用它，然后拿 `createSession()` 去跑循环。
 * 想验证"扩展不改主程序"？把 config 里的插件删掉再跑：工具消失、提示词里的工具清单
 * 跟着变、循环一行没动。
 */

import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { resolveWebSearchApiKey, type HarnessConfig } from './core/config.js'
import { HarnessError } from './core/errors.js'
import { Logger } from './core/logger.js'
import { createSessionId, SessionStore, type SessionSummary } from './core/persistence.js'
import {
  collectToolPromptSections,
  defaultSections,
  PromptAssembler,
  type PromptSection,
} from './core/prompt.js'
import type { PostHook, PreHook } from './core/pipeline.js'
import { approvalPolicy, commandPolicy, sandboxPolicy, secretPolicy, spillPolicy } from './security/policies.js'
import { ApprovalBroker } from './security/approval.js'
import { QuestionBroker } from './interaction/questions.js'
import { WorkspaceChangeRecorder } from './core/workspace-changes.js'
import { describeSandbox } from './security/sandbox.js'
import { ToolRegistry, type PluginHost } from './ext/registry.js'
import { loadPlugins } from './ext/plugins.js'
import { BUILTIN_PLUGINS } from './plugins/builtin.js'
import { discoverSkills, loadSkillBody, type SkillSummary } from './ext/skills.js'
import { connectMcpServer, type McpConnection } from './ext/mcp/bridge.js'
import { StdioTransport } from './ext/mcp/transport.js'
import { createBuiltinTools } from './tools/index.js'
import { createWebSearchProvider } from './web/search-provider.js'
import { createWebService, type WebService } from './web/service.js'
import type { WebSearchProvider } from './web/types.js'
import type { ToolDefinition } from './tools/types.js'
import { createAdapter } from './llm/registry.js'
import type { LlmAdapter } from './llm/adapter.js'
import type { ResolvedAdapterInfo } from './llm/registry.js'
import { MemoryIndex } from './longrun/memory.js'
import { spillDirFor } from './security/spill.js'
import { VERSION } from './core/version.js'
import { MULTI_AGENT_TOOL_NAMES, multiPromptSections } from './multi/tools.js'
import type { SessionRuntime } from './runtime.js'

export interface PorterAIOptions {
  logger?: Logger
  /** 测试/演示时禁用 MCP 等外部副作用（默认 false） */
  skipMcp?: boolean
  /** 测试/演示注入自定义适配器工厂（默认按配置创建） */
  adapterFactory?: () => LlmAdapter
}

export interface CapabilityReport {
  version: string
  workspace: string
  stateDir: string
  sandbox: string
  approval: string
  provider: string
  baseUrl: string
  model: string
  tools: Array<{ name: string; source: string; origin?: string; description: string; category?: string }>
  skills: Array<{ name: string; description: string }>
  plugins: Array<{ name: string; description?: string }>
  mcp: Array<{ name: string; tools: string[]; ok: boolean; error?: string }>
  memory: { enabled: boolean; docs: number; terms: number }
  compaction: {
    enabled: boolean
    maxContextTokens: number
    contextWindowTokens?: number
    keepTail: number
    pruneToolResults: boolean
  }
  webSearch: { enabled: boolean; ready: boolean; provider: string }
  multiAgent: { enabled: boolean; maxConcurrent: number; maxDepth: number }
}

export interface CreateSessionOptions {
  /** 子代理深度（根 = 0） */
  depth?: number
  parentSessionId?: string
  /** fork：把父会话事件复制进子会话 */
  forkFrom?: { events: readonly import('./core/events.js').SessionEvent[] }
  id?: string
}

export class PorterAI {
  readonly config: HarnessConfig
  readonly logger: Logger
  readonly store: SessionStore
  readonly baseRegistry: ToolRegistry
  readonly preHooks: PreHook[]
  readonly postHooks: PostHook[]
  readonly promptSections: PromptSection[]
  readonly approvalBroker: ApprovalBroker
  readonly questionBroker: QuestionBroker
  readonly workspaceChanges: WorkspaceChangeRecorder
  readonly spillDir: string
  readonly adapterInfo: ResolvedAdapterInfo
  readonly webSearch?: WebSearchProvider
  readonly web: WebService
  private readonly adapterFactory?: () => LlmAdapter
  skills: SkillSummary[]
  plugins: Array<{ name: string; description?: string }> = []
  readonly mcp: McpConnection[] = []
  readonly mcpFailures: Array<{ name: string; error: string }> = []
  memory?: MemoryIndex
  private closed = false

  private constructor(config: HarnessConfig, logger: Logger, options: PorterAIOptions = {}) {
    this.config = config
    this.logger = logger
    this.adapterFactory = options.adapterFactory
    this.store = new SessionStore(join(config.stateDir, 'sessions'), {
      fsync: config.sessionFsync,
      version: VERSION,
    })
    this.baseRegistry = new ToolRegistry()
    this.workspaceChanges = new WorkspaceChangeRecorder({
      workspace: config.workspace,
      stateDir: config.stateDir,
      logger,
    })
    this.preHooks = [
      sandboxPolicy(config.sandbox, config.workspace),
      commandPolicy(),
      secretPolicy(),
      async (exec, next) => {
        // 非 git 工作区靠文件工具修改前后的内容捕获本轮改动；必须在审批前执行，
        // 这样批准后真正落盘时已经有基线。apply_patch 会涉及多个路径（含 Move to 目标），
        // 统一从工具的 paths() 取，避免只捕获单个 path 参数。
        if (
          exec.tool.name === 'write_file' ||
          exec.tool.name === 'edit_file' ||
          exec.tool.name === 'apply_patch'
        ) {
          for (const target of exec.tool.paths?.(exec.args) ?? []) {
            if (typeof target === 'string' && target !== '') {
              this.workspaceChanges.captureBefore(exec.sessionId, exec.turn, resolve(exec.cwd, target))
            }
          }
        }
        return await next()
      },
      approvalPolicy(config.approval),
    ]
    this.spillDir = spillDirFor(config.stateDir)
    this.postHooks = [
      spillPolicy({ cwd: config.workspace, dir: this.spillDir, maxChars: config.spillMaxChars }),
    ]
    this.promptSections = []
    this.approvalBroker = new ApprovalBroker({ timeoutMs: config.approvalTimeoutMs })
    this.questionBroker = new QuestionBroker({ timeoutMs: config.questionTimeoutMs })
    this.skills = []
    this.adapterInfo = createAdapter(config)
    if (config.web.search.enabled) {
      const apiKey = resolveWebSearchApiKey(config)
      if (apiKey !== '') {
        this.webSearch = createWebSearchProvider(config.web.search, apiKey)
      }
    }
    this.web = createWebService({
      ...(this.webSearch === undefined ? {} : { search: this.webSearch }),
    })
  }

  static async create(config: HarnessConfig, options: PorterAIOptions = {}): Promise<PorterAI> {
    const logger =
      options.logger ??
      new Logger({ dir: join(config.stateDir, 'logs'), level: config.logLevel, scope: 'porterai' })
    mkdirSync(join(config.stateDir, 'sessions'), { recursive: true })
    mkdirSync(join(config.stateDir, 'logs'), { recursive: true })
    mkdirSync(join(config.stateDir, 'spill'), { recursive: true })

    const app = new PorterAI(config, logger, options)
    app.logger.info('boot', {
      version: VERSION,
      workspace: config.workspace,
      sandbox: config.sandbox,
      provider: config.provider,
      model: config.model,
      streaming: config.streaming,
    })

    // 先发现配置里声明的技能，再加载插件（插件可以追加技能目录）。
    const skillDirs = [...config.skillsDirs]
    let discovered = discoverSkills(skillDirs)
    for (const warning of discovered.warnings) app.logger.warn('skill warning', { warning })

    const host: PluginHost = {
      configDir: config.configPath === undefined ? config.workspace : dirname(config.configPath),
      workspace: config.workspace,
      tools: app.baseRegistry,
      preHooks: app.preHooks,
      postHooks: app.postHooks,
      promptSections: app.promptSections,
      skillDirs,
      registerTool: (tool: ToolDefinition, origin?: string) =>
        app.baseRegistry.register({ tool, source: 'plugin', ...(origin === undefined ? {} : { origin }) }),
      addPreHook: (hook) => app.preHooks.push(hook),
      addPostHook: (hook) => app.postHooks.push(hook),
      addPromptSection: (section) => {
        if (app.promptSections.some((existing) => existing.name === section.name)) {
          throw new HarnessError('CONFIG_INVALID', `提示词段落重名: ${section.name}`)
        }
        app.promptSections.push(section)
      },
      addSkillDir: (dir) => {
        if (!skillDirs.includes(dir)) skillDirs.push(dir)
      },
      log: (level, message) => app.logger[level](`[plugin] ${message}`),
    }

    // 内置插件与用户配置的插件走同一个 host API；它们默认挂载，可用 section/name 校验发现冲突。
    for (const plugin of BUILTIN_PLUGINS) {
      await plugin.apply(host)
    }
    const loadedPlugins = await loadPlugins(config.plugins, host, app.logger)
    app.plugins = [
      ...BUILTIN_PLUGINS.map((plugin) => ({
        name: plugin.name,
        ...(plugin.description === undefined ? {} : { description: plugin.description }),
      })),
      ...loadedPlugins.descriptions.map((plugin) => ({
        name: plugin.name,
        ...(plugin.description === undefined ? {} : { description: plugin.description }),
      })),
    ]
    // 插件可能加了技能目录：重新扫描并合并。
    if (skillDirs.length > config.skillsDirs.length) {
      discovered = discoverSkills(skillDirs)
      for (const warning of discovered.warnings) app.logger.warn('skill warning', { warning })
    }
    app.skills = discovered.skills

    // 提前校验插件提示词段落与默认段落不重名（否则会在第一次建会话时才失败）。
    new PromptAssembler([...defaultSections(), ...app.promptSections])

    // 内置工具（技能/记忆按配置挂载）。
    for (const tool of createBuiltinTools({
      memory: config.memory.enabled,
      skills: app.skills.length > 0,
      questionTimeoutMs: config.questionTimeoutMs,
      ...(app.webSearch === undefined
        ? {}
        : { webSearch: { maxQueries: config.web.search.maxQueries } }),
    })) {
      if (app.baseRegistry.has(tool.name)) continue
      app.baseRegistry.register({ tool, source: 'builtin' })
    }

    // 记忆索引：懒构建，启动不扫历史。
    if (config.memory.enabled) {
      app.memory = new MemoryIndex(config.stateDir, app.store, app.logger)
    }

    // MCP：失败不阻塞启动，但会在 capabilities 里显式列出（可诊断 > 静默）。
    if (options.skipMcp !== true) {
      for (const server of config.mcpServers) {
        try {
          const transport = new StdioTransport(server.command, server.args ?? [], {
            cwd: server.cwd ?? config.workspace,
            ...(server.env === undefined ? {} : { env: server.env }),
          })
          await transport.start()
          const connection = await connectMcpServer({
            registry: app.baseRegistry,
            transport,
            serverName: server.name,
            logger: app.logger,
          })
          app.mcp.push(connection)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          app.mcpFailures.push({ name: server.name, error: message })
          app.logger.error('MCP server 连接失败（已跳过）', { server: server.name, error: message })
        }
      }
    }

    app.logger.info('capabilities ready', {
      tools: app.baseRegistry.names().length,
      skills: app.skills.length,
      plugins: app.plugins.length,
      mcp: app.mcp.length,
    })
    return app
  }

  /** 每个会话一个适配器实例（mock 是有状态的；真实适配器无状态但创建很便宜）。 */
  createAdapter(): LlmAdapter {
    return this.adapterFactory === undefined ? createAdapter(this.config).adapter : this.adapterFactory()
  }

  async createSession(options: CreateSessionOptions = {}): Promise<SessionRuntime> {
    const { SessionRuntime } = await import('./runtime.js')
    const created = this.store.create(this.config.workspace, options.id ?? createSessionId(), {
      ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
    })
    if (options.forkFrom !== undefined) {
      const { SessionLog } = await import('./core/session.js')
      const seeded = new SessionLog(created.session.id, options.forkFrom.events)
      seeded.attachSink((event) => created.file.append(event))
      return new SessionRuntime(this, created.file, seeded, options)
    }
    return new SessionRuntime(this, created.file, created.session, options)
  }

  async openSession(id: string): Promise<SessionRuntime> {
    const { SessionRuntime } = await import('./runtime.js')
    const opened = this.store.open(id)
    return new SessionRuntime(this, opened.file, opened.session, {})
  }

  listSessions(options: { includeSubagents?: boolean } = {}): SessionSummary[] {
    const sessions = this.store.list()
    if (options.includeSubagents === true) return sessions
    return sessions.filter((session) => session.parentSessionId === undefined)
  }

  /** 给 `porterai capabilities` / Web `/api/capabilities` 的结构化报告。 */
  capabilities(): CapabilityReport {
    return {
      version: VERSION,
      workspace: this.config.workspace,
      stateDir: this.config.stateDir,
      sandbox: describeSandbox(this.config.sandbox),
      approval: this.config.approval,
      provider: this.config.provider,
      baseUrl: this.adapterInfo.baseUrl,
      model: this.config.model,
      tools: this.baseRegistry.entries().map((entry) => ({
        name: entry.tool.name,
        source: entry.source,
        ...(entry.origin === undefined ? {} : { origin: entry.origin }),
        description: entry.tool.description,
        ...(entry.tool.category === undefined ? {} : { category: entry.tool.category }),
      })),
      skills: this.skills.map((skill) => ({ name: skill.name, description: skill.description })),
      plugins: this.plugins,
      mcp: [
        ...this.mcp.map((connection) => ({
          name: connection.serverName,
          tools: connection.tools,
          ok: true,
        })),
        ...this.mcpFailures.map((failure) => ({ name: failure.name, tools: [] as string[], ok: false, error: failure.error })),
      ],
      memory: {
        enabled: this.config.memory.enabled,
        docs: this.memory?.stats().docs ?? 0,
        terms: this.memory?.stats().terms ?? 0,
      },
      compaction: {
        enabled: this.config.compaction.enabled,
        maxContextTokens: this.config.compaction.maxContextTokens,
        ...(this.config.compaction.contextWindowTokens === undefined
          ? {}
          : { contextWindowTokens: this.config.compaction.contextWindowTokens }),
        keepTail: this.config.compaction.keepTail,
        pruneToolResults: this.config.compaction.pruneToolResults,
      },
      webSearch: {
        enabled: this.config.web.search.enabled,
        ready: this.webSearch !== undefined,
        provider: this.config.web.search.provider,
      },
      multiAgent: { ...this.config.multiAgent },
    }
  }

  /** 供 CLI 的 `prompt` 命令：不建会话，直接组装一次。 */
  async assemblePrompt(): Promise<{ text: string; sections: Array<{ name: string; order: number; chars: number }> }> {
    const { loadInstructions } = await import('./core/prompt.js')
    const assembler = new PromptAssembler([...defaultSections(), ...this.promptSections])
    const toolNames = [...this.baseRegistry.names()]
    if (this.config.multiAgent.enabled) {
      for (const name of MULTI_AGENT_TOOL_NAMES) {
        if (!toolNames.includes(name)) toolNames.push(name)
      }
    }
    return assembler.assemble({
      workspace: this.config.workspace,
      sandbox: this.config.sandbox,
      approval: this.config.approval,
      model: `${this.config.provider}:${this.config.model}`,
      platform: `${process.platform} ${process.arch} · node ${process.version}`,
      tools: toolNames,
      plugins: this.plugins.map((plugin) => plugin.name),
      skills: this.skills.map((skill) => ({ name: skill.name, description: skill.description })),
      instructions: loadInstructions(this.config.workspace, this.config.instructions),
      toolSections: [
        ...collectToolPromptSections(this.baseRegistry.tools()),
        ...(this.config.multiAgent.enabled ? multiPromptSections : []),
      ],
    })
  }

  skillBody(name: string): string | undefined {
    const skill = this.skills.find((candidate) => candidate.name === name)
    return skill === undefined ? undefined : loadSkillBody(skill)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.approvalBroker.close()
    this.questionBroker.close()
    this.workspaceChanges.close()
    for (const connection of this.mcp) connection.client.close()
    this.logger.info('shutdown')
  }
}
