/**
 * PorterAI Harness · 配置
 *
 * 设计目标不是"参数越多越好"，而是**可诊断**：
 *   - 分层合并：默认值 < 用户配置 < 项目配置 < 环境变量 < CLI 参数；
 *   - 每个生效值都能回答"从哪来"（`porterai config` 会打印来源）；
 *   - 未知/非法配置**大声失败**，而不是静默忽略（配置错误是部署事故的头号来源）。
 *
 * 安全默认值：
 *   - sandbox = workspace-write（只允许改工作目录）
 *   - approval = auto（危险命令转人工审批；没有审批通道时 fail-closed）
 *   - server 只监听 127.0.0.1
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { HarnessError } from './errors.js'
import { parseSandboxMode, type SandboxMode } from '../security/sandbox.js'
import { knownModelContextWindow } from '../llm/model-info.js'
import { validateToolOrder } from './tool-order.js'

export type ApprovalMode = 'auto' | 'strict' | 'off'
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface McpServerConfig {
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
  /** 子进程工作目录（默认与 workspace 相同） */
  cwd?: string
}

export interface WebSearchConfigFile {
  enabled?: boolean
  provider?: string
  baseUrl?: string
  apiKeyEnv?: string
  count?: number
  maxQueries?: number
  requestsPerSecond?: number
  timeoutMs?: number
  summaryMaxChars?: number
  maxRetries?: number
  retryDelayMs?: number
  cacheTtlMs?: number
}

export type WebSearchProviderId = 'deepseek-search-api' | 'tavily'

export interface WebSearchConfig {
  enabled: boolean
  provider: WebSearchProviderId
  baseUrl: string
  apiKeyEnv: string
  count: number
  maxQueries: number
  requestsPerSecond: number
  timeoutMs: number
  summaryMaxChars: number
  maxRetries: number
  retryDelayMs: number
  cacheTtlMs: number
}

export interface ConfigFile {
  provider?: string
  model?: string
  baseUrl?: string
  apiKey?: string
  apiKeyEnv?: string
  temperature?: number
  maxOutputTokens?: number
  requestTimeoutMs?: number
  retries?: number
  sandbox?: string
  approval?: string
  approvalTimeoutMs?: number
  /** ask_user_question 等人回答的超时（毫秒） */
  questionTimeoutMs?: number
  maxSteps?: number
  /** 模型可见工具顺序；必须包含 <unlisted-tools>，缺省按名称字典序 */
  toolOrder?: string[]
  maxParallelToolCalls?: number
  toolTimeoutMs?: number
  spillMaxChars?: number
  streaming?: boolean
  sessionFsync?: boolean
  compaction?: {
    enabled?: boolean
    maxContextTokens?: number
    contextWindowTokens?: number
    keepTail?: number
    reserveTokens?: number
    pruneToolResults?: boolean
    toolResultPruneThresholdChars?: number
    toolResultPruneHeadChars?: number
    toolResultPruneTailChars?: number
  }
  web?: {
    search?: WebSearchConfigFile
  }
  multiAgent?: {
    enabled?: boolean
    maxConcurrent?: number
    maxDepth?: number
  }
  memory?: { enabled?: boolean }
  server?: { host?: string; port?: number; token?: string }
  plugins?: string[]
  skillsDirs?: string[]
  mcpServers?: McpServerConfig[]
  instructions?: string[]
  headers?: Record<string, string>
  logLevel?: string
  ignore?: string[]
}

export interface HarnessConfig {
  workspace: string
  stateDir: string
  configPath?: string
  configSources: string[]

  provider: string
  model: string
  baseUrl: string
  apiKey: string
  apiKeyEnv: string
  headers: Record<string, string>
  temperature: number
  maxOutputTokens?: number
  requestTimeoutMs: number
  retries: number

  sandbox: SandboxMode
  approval: ApprovalMode
  approvalTimeoutMs: number
  questionTimeoutMs: number
  maxSteps: number
  /** 模型可见工具顺序；缺省按名称字典序排序 */
  toolOrder?: string[]
  maxParallelToolCalls: number
  toolTimeoutMs: number
  spillMaxChars: number
  streaming: boolean
  sessionFsync: boolean
  ignore: string[]

  compaction: {
    enabled: boolean
    maxContextTokens: number
    contextWindowTokens?: number
    keepTail: number
    reserveTokens: number
    pruneToolResults: boolean
    toolResultPruneThresholdChars: number
    toolResultPruneHeadChars: number
    toolResultPruneTailChars: number
  }
  web: { search: WebSearchConfig }
  multiAgent: { enabled: boolean; maxConcurrent: number; maxDepth: number }
  memory: { enabled: boolean }
  server: { host: string; port: number; token?: string }

  plugins: string[]
  skillsDirs: string[]
  mcpServers: McpServerConfig[]
  instructions: string[]
  logLevel: LogLevel
}

export interface ConfigFlagOverrides {
  workspace?: string
  configPath?: string
  provider?: string
  model?: string
  baseUrl?: string
  sandbox?: string
  approval?: string
  maxSteps?: number
  toolTimeoutMs?: number
  stream?: boolean
  verbose?: boolean
  serverPort?: number
  serverHost?: string
  serverToken?: string
}

export interface LoadedConfig {
  config: HarnessConfig
  /** 非致命问题：会在 `doctor`/`config` 里显示，不阻止启动 */
  warnings: string[]
  /** 合并顺序（从低到高），用于诊断 */
  sources: string[]
}

export const WEB_SEARCH_PROVIDER_DEFAULTS: Record<WebSearchProviderId, { baseUrl: string; apiKeyEnv: string }> = {
  'deepseek-search-api': {
    baseUrl: 'https://api.deepseek.com/v1/tools',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  tavily: {
    baseUrl: 'https://api.tavily.com',
    apiKeyEnv: 'TAVILY_API_KEY',
  },
}

const DEFAULTS = {
  provider: 'deepseek',
  model: 'deepseek-chat',
  baseUrl: 'https://api.deepseek.com',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  temperature: 0.2,
  requestTimeoutMs: 180_000,
  retries: 2,
  sandbox: 'workspace-write' as SandboxMode,
  approval: 'auto' as ApprovalMode,
  approvalTimeoutMs: 300_000,
  questionTimeoutMs: 600_000,
  maxSteps: 200,
  maxParallelToolCalls: 4,
  toolTimeoutMs: 120_000,
  spillMaxChars: 12_000,
  streaming: true,
  sessionFsync: true,
  compaction: {
    enabled: true,
    maxContextTokens: 60_000,
    keepTail: 8,
    reserveTokens: 8_000,
    pruneToolResults: true,
    toolResultPruneThresholdChars: 8_192,
    toolResultPruneHeadChars: 4_096,
    toolResultPruneTailChars: 1_024,
  },
  web: {
    search: {
      enabled: true,
      provider: 'deepseek-search-api' as const,
      baseUrl: 'https://api.deepseek.com/v1/tools',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      count: 8,
      maxQueries: 5,
      requestsPerSecond: 5,
      timeoutMs: 30_000,
      summaryMaxChars: 800,
      maxRetries: 2,
      retryDelayMs: 500,
      cacheTtlMs: 300_000,
    },
  },
  multiAgent: { enabled: true, maxConcurrent: 4, maxDepth: 2 },
  memory: { enabled: true },
  server: { host: '127.0.0.1', port: 5678 },
  instructions: ['PORTERAI.md', 'AGENTS.md'],
  ignore: ['**/node_modules/**', '**/.git/**', '**/.porterai/**', '**/dist/**'],
  logLevel: 'info' as LogLevel,
}

export function porteraiHome(): string {
  return process.env.PORTERAI_HOME ?? join(homedir(), '.porterai')
}

export function userConfigPath(): string {
  return join(porteraiHome(), 'config.json')
}

export function credentialsPath(): string {
  return join(porteraiHome(), 'credentials.json')
}

/** 读取 `.env`（存在才读），不覆盖已有环境变量。返回加载的键数。 */
export function loadDotEnv(path: string): number {
  if (!existsSync(path)) return 0
  let loaded = 0
  const text = readFileSync(path, 'utf8')
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match === null) continue
    const [, key, rawValue] = match
    if (key === undefined || rawValue === undefined) continue
    if (process.env[key] !== undefined) continue
    let value = rawValue.trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    } else {
      const comment = value.indexOf(' #')
      if (comment >= 0) value = value.slice(0, comment).trim()
    }
    process.env[key] = value
    loaded += 1
  }
  return loaded
}

function readConfigFile(path: string): ConfigFile {
  if (!existsSync(path)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new HarnessError('CONFIG_INVALID', `配置文件不是合法 JSON：${path}`, { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HarnessError('CONFIG_INVALID', `配置文件顶层必须是对象：${path}`)
  }
  return parsed as ConfigFile
}

/** 浅合并嵌套对象（只处理一层嵌套，够用且可预测）。 */
function mergeConfig(base: ConfigFile, patch: ConfigFile): ConfigFile {
  const merged: ConfigFile = { ...base, ...patch }
  for (const key of ['compaction', 'multiAgent', 'memory', 'server'] as const) {
    const left = base[key]
    const right = patch[key]
    if (left !== undefined && right !== undefined) {
      ;(merged as Record<string, unknown>)[key] = { ...left, ...right }
    }
  }
  if (base.web !== undefined || patch.web !== undefined) {
    merged.web = {
      ...(base.web ?? {}),
      ...(patch.web ?? {}),
      ...((base.web?.search !== undefined || patch.web?.search !== undefined)
        ? { search: { ...(base.web?.search ?? {}), ...(patch.web?.search ?? {}) } }
        : {}),
    }
  }
  if (base.headers !== undefined || patch.headers !== undefined) {
    merged.headers = { ...(base.headers ?? {}), ...(patch.headers ?? {}) }
  }
  return merged
}

function positiveInt(value: number | undefined, fallback: number, name: string, warnings: string[]): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    warnings.push(`${name}=${String(value)} 不是正整数，已使用默认值 ${fallback}`)
    return fallback
  }
  return value
}

function readCredentials(): Record<string, string> {
  const path = credentialsPath()
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

/** 保存 API key 到用户级凭据文件（比放进项目配置安全：项目会被提交）。 */
export function saveCredential(provider: string, apiKey: string): string {
  const path = credentialsPath()
  mkdirSync(porteraiHome(), { recursive: true })
  const current = readCredentials()
  current[provider] = apiKey
  writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return path
}

/** 最近一次由 Web 设置保存的工作区；`serve`/`start` 在没有显式 --cwd 时使用它。 */
export interface ServerSettings {
  workspace: string
}

export function serverSettingsPath(): string {
  return join(porteraiHome(), 'server.json')
}

export function readServerSettings(): ServerSettings | undefined {
  const path = serverSettingsPath()
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const workspace = (parsed as Record<string, unknown>).workspace
    if (typeof workspace !== 'string' || workspace.trim() === '') return undefined
    return { workspace: resolve(workspace) }
  } catch {
    return undefined
  }
}

export function saveServerSettings(settings: ServerSettings): string {
  const path = serverSettingsPath()
  mkdirSync(porteraiHome(), { recursive: true })
  const workspace = resolve(settings.workspace)
  writeFileSync(
    path,
    `${JSON.stringify({ version: 1, workspace, updatedAt: Date.now() }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  )
  return path
}

/** 按 provider 选择正确的环境变量，避免把 OpenAI key 误发给 DeepSeek（反之亦然）。 */
const PROVIDER_KEY_ENV: Record<string, string> = {
  deepseek: 'DEEPSEEK_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
}

export function resolveApiKey(config: Pick<HarnessConfig, 'provider' | 'apiKeyEnv' | 'apiKey'>): string {
  const candidates = [
    process.env[config.apiKeyEnv],
    PROVIDER_KEY_ENV[config.provider.toLowerCase()] === undefined
      ? undefined
      : process.env[PROVIDER_KEY_ENV[config.provider.toLowerCase()] ?? ''],
    process.env.PORTERAI_API_KEY,
  ]
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== '') return candidate
  }
  const fromFile = readCredentials()[config.provider]
  if (fromFile !== undefined && fromFile !== '') return fromFile
  return config.apiKey
}

/** 搜索凭据独立于聊天 provider；默认复用 DeepSeek 的凭据解析规则。 */
export function resolveWebSearchApiKey(config: HarnessConfig): string {
  const fromEnv = process.env[config.web.search.apiKeyEnv]
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  if (
    config.web.search.provider === 'deepseek-search-api' &&
    config.provider.toLowerCase() === 'deepseek' &&
    config.web.search.apiKeyEnv === config.apiKeyEnv &&
    config.apiKey !== ''
  ) {
    return config.apiKey
  }
  return ''
}

export function maskSecret(secret: string): string {
  if (secret === '') return '（未设置）'
  if (secret.length <= 8) return '****'
  return `${secret.slice(0, 3)}…${secret.slice(-4)}`
}

export interface LoadConfigOptions {
  cwd?: string
  flags?: ConfigFlagOverrides
  /** 测试用：不读 .env、不读用户配置 */
  isolated?: boolean
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const flags = options.flags ?? {}
  const warnings: string[] = []
  const sources: string[] = ['defaults']
  const startCwd = resolve(options.cwd ?? process.cwd())
  const workspace = resolve(flags.workspace ?? process.env.PORTERAI_WORKSPACE ?? startCwd)

  // 1. 环境文件：工作目录优先，用户目录兜底。不覆盖进程里已有的变量。
  if (options.isolated !== true) {
    const loadedWorkspace = loadDotEnv(join(workspace, '.env'))
    if (loadedWorkspace > 0) sources.push(`${join(workspace, '.env')}（.env，${loadedWorkspace} 个变量）`)
    const loadedHome = loadDotEnv(join(porteraiHome(), '.env'))
    if (loadedHome > 0) sources.push(`${join(porteraiHome(), '.env')}（.env，${loadedHome} 个变量）`)
  }

  // 2. 用户级配置 → 项目配置（后者覆盖前者）。
  let file: ConfigFile = {}
  const userPath = userConfigPath()
  if (options.isolated !== true && existsSync(userPath)) {
    file = mergeConfig(file, readConfigFile(userPath))
    sources.push(userPath)
  }
  const projectPath = flags.configPath ?? process.env.PORTERAI_CONFIG ?? join(workspace, 'porterai.config.json')
  const resolvedProjectPath = isAbsolute(projectPath) ? projectPath : resolve(projectPath)
  const configPath = existsSync(resolvedProjectPath) ? resolvedProjectPath : undefined
  if (configPath !== undefined) {
    file = mergeConfig(file, readConfigFile(configPath))
    sources.push(configPath)
  }
  const configDir = configPath === undefined ? workspace : resolve(configPath, '..')

  // 3. 环境变量（显式覆盖配置文件）。
  const envFile: ConfigFile = {}
  const env = process.env
  if (env.PORTERAI_PROVIDER !== undefined) envFile.provider = env.PORTERAI_PROVIDER
  if (env.PORTERAI_MODEL ?? env.LLM_MODEL !== undefined) envFile.model = env.PORTERAI_MODEL ?? env.LLM_MODEL
  if (env.PORTERAI_BASE_URL ?? env.LLM_BASE_URL !== undefined) {
    envFile.baseUrl = env.PORTERAI_BASE_URL ?? env.LLM_BASE_URL
  }
  if (env.PORTERAI_SANDBOX !== undefined) envFile.sandbox = env.PORTERAI_SANDBOX
  if (env.PORTERAI_APPROVAL !== undefined) envFile.approval = env.PORTERAI_APPROVAL
  if (env.PORTERAI_MAX_STEPS !== undefined) envFile.maxSteps = Number(env.PORTERAI_MAX_STEPS)
  if (env.PORTERAI_TOOL_TIMEOUT_MS !== undefined) envFile.toolTimeoutMs = Number(env.PORTERAI_TOOL_TIMEOUT_MS)
  if (env.PORTERAI_FSYNC !== undefined) envFile.sessionFsync = env.PORTERAI_FSYNC !== '0'
  if (env.PORTERAI_STREAM !== undefined) envFile.streaming = env.PORTERAI_STREAM !== '0'
  if (env.PORTERAI_LOG_LEVEL !== undefined) envFile.logLevel = env.PORTERAI_LOG_LEVEL
  if (Object.keys(envFile).length > 0) {
    file = mergeConfig(file, envFile)
    sources.push('environment')
  }

  // 4. CLI 参数（最高优先级）。
  const flagFile: ConfigFile = {}
  if (flags.provider !== undefined) flagFile.provider = flags.provider
  if (flags.model !== undefined) flagFile.model = flags.model
  if (flags.baseUrl !== undefined) flagFile.baseUrl = flags.baseUrl
  if (flags.sandbox !== undefined) flagFile.sandbox = flags.sandbox
  if (flags.approval !== undefined) flagFile.approval = flags.approval
  if (flags.maxSteps !== undefined) flagFile.maxSteps = flags.maxSteps
  if (flags.toolTimeoutMs !== undefined) flagFile.toolTimeoutMs = flags.toolTimeoutMs
  if (flags.stream !== undefined) flagFile.streaming = flags.stream
  if (flags.serverPort !== undefined || flags.serverHost !== undefined || flags.serverToken !== undefined) {
    flagFile.server = {
      ...(flags.serverHost === undefined ? {} : { host: flags.serverHost }),
      ...(flags.serverPort === undefined ? {} : { port: flags.serverPort }),
      ...(flags.serverToken === undefined ? {} : { token: flags.serverToken }),
    }
  }
  if (Object.keys(flagFile).length > 0) {
    file = mergeConfig(file, flagFile)
    sources.push('cli')
  }

  const sandboxRaw = file.sandbox ?? DEFAULTS.sandbox
  const sandbox = parseSandboxMode(String(sandboxRaw))
  if (sandbox !== sandboxRaw) warnings.push(`sandbox="${sandboxRaw}" 不是合法值，已回退为 ${sandbox}`)

  const approvalRaw = String(file.approval ?? DEFAULTS.approval)
  const approval: ApprovalMode =
    approvalRaw === 'auto' || approvalRaw === 'strict' || approvalRaw === 'off' ? approvalRaw : DEFAULTS.approval
  if (approval !== approvalRaw) warnings.push(`approval="${approvalRaw}" 不是 auto|strict|off，已回退为 ${approval}`)

  const logLevelRaw = String(file.logLevel ?? DEFAULTS.logLevel)
  const logLevel: LogLevel = ['debug', 'info', 'warn', 'error'].includes(logLevelRaw)
    ? (logLevelRaw as LogLevel)
    : DEFAULTS.logLevel
  const toolOrder = validateToolOrder(file.toolOrder)

  const skillsDirs = (file.skillsDirs ?? ['skills']).map((dir) => resolve(configDir, dir))
  const stateDir = resolve(process.env.PORTERAI_STATE_DIR ?? join(workspace, '.porterai'))
  const provider = String(file.provider ?? DEFAULTS.provider)
  const model = String(file.model ?? DEFAULTS.model)
  const knownContextWindow = knownModelContextWindow(provider, model)
  const contextWindowTokens =
    file.compaction?.contextWindowTokens === undefined
      ? knownContextWindow
      : positiveInt(
          file.compaction.contextWindowTokens,
          knownContextWindow ?? DEFAULTS.compaction.maxContextTokens,
          'compaction.contextWindowTokens',
          warnings,
        )
  const searchConfig = file.web?.search
  const searchProvider = String(searchConfig?.provider ?? DEFAULTS.web.search.provider)
  if (searchProvider !== 'deepseek-search-api' && searchProvider !== 'tavily') {
    throw new HarnessError('CONFIG_INVALID', `未知 web.search.provider：${searchProvider}`)
  }
  const searchProviderDefaults = WEB_SEARCH_PROVIDER_DEFAULTS[searchProvider]
  const searchBaseUrl = String(searchConfig?.baseUrl ?? searchProviderDefaults.baseUrl).replace(/\/+$/, '')
  let parsedSearchUrl: URL
  try {
    parsedSearchUrl = new URL(searchBaseUrl)
  } catch {
    throw new HarnessError('CONFIG_INVALID', `web.search.baseUrl 不是合法的 http(s) URL：${searchBaseUrl}`)
  }
  if (parsedSearchUrl.protocol !== 'http:' && parsedSearchUrl.protocol !== 'https:') {
    throw new HarnessError('CONFIG_INVALID', `web.search.baseUrl 只允许 http(s)：${searchBaseUrl}`)
  }
  const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
  if (parsedSearchUrl.protocol === 'http:' && !loopbackHosts.has(parsedSearchUrl.hostname.toLowerCase())) {
    throw new HarnessError(
      'CONFIG_INVALID',
      `web.search.baseUrl 非本机地址必须使用 https://（当前：${searchBaseUrl}）`,
    )
  }
  const searchApiKeyEnv = String(searchConfig?.apiKeyEnv ?? searchProviderDefaults.apiKeyEnv).trim()
  if (searchApiKeyEnv === '') {
    throw new HarnessError('CONFIG_INVALID', 'web.search.apiKeyEnv 不能为空')
  }
  const searchMaxQueries = positiveInt(
    searchConfig?.maxQueries,
    DEFAULTS.web.search.maxQueries,
    'web.search.maxQueries',
    warnings,
  )
  if (searchMaxQueries > 10) {
    warnings.push('web.search.maxQueries 最多为 10，已按 10 处理')
  }

  const config: HarnessConfig = {
    workspace,
    stateDir,
    ...(configPath === undefined ? {} : { configPath }),
    configSources: sources,
    provider,
    model,
    baseUrl: String(file.baseUrl ?? DEFAULTS.baseUrl).replace(/\/+$/, ''),
    apiKey: String(file.apiKey ?? ''),
    apiKeyEnv: String(file.apiKeyEnv ?? DEFAULTS.apiKeyEnv),
    headers: { ...(file.headers ?? {}) },
    temperature: typeof file.temperature === 'number' ? file.temperature : DEFAULTS.temperature,
    ...(file.maxOutputTokens === undefined ? {} : { maxOutputTokens: file.maxOutputTokens }),
    requestTimeoutMs: positiveInt(file.requestTimeoutMs, DEFAULTS.requestTimeoutMs, 'requestTimeoutMs', warnings),
    retries: positiveInt(file.retries, DEFAULTS.retries, 'retries', warnings),
    sandbox,
    approval,
    approvalTimeoutMs: positiveInt(file.approvalTimeoutMs, DEFAULTS.approvalTimeoutMs, 'approvalTimeoutMs', warnings),
    questionTimeoutMs: positiveInt(file.questionTimeoutMs, DEFAULTS.questionTimeoutMs, 'questionTimeoutMs', warnings),
    maxSteps: positiveInt(file.maxSteps, DEFAULTS.maxSteps, 'maxSteps', warnings),
    ...(toolOrder === undefined ? {} : { toolOrder }),
    maxParallelToolCalls: positiveInt(
      file.maxParallelToolCalls,
      DEFAULTS.maxParallelToolCalls,
      'maxParallelToolCalls',
      warnings,
    ),
    toolTimeoutMs: positiveInt(file.toolTimeoutMs, DEFAULTS.toolTimeoutMs, 'toolTimeoutMs', warnings),
    spillMaxChars: positiveInt(file.spillMaxChars, DEFAULTS.spillMaxChars, 'spillMaxChars', warnings),
    streaming: file.streaming ?? DEFAULTS.streaming,
    sessionFsync: file.sessionFsync ?? DEFAULTS.sessionFsync,
    ignore: file.ignore ?? DEFAULTS.ignore,
    compaction: {
      enabled: file.compaction?.enabled ?? DEFAULTS.compaction.enabled,
      maxContextTokens: positiveInt(
        file.compaction?.maxContextTokens,
        DEFAULTS.compaction.maxContextTokens,
        'compaction.maxContextTokens',
        warnings,
      ),
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
      keepTail: positiveInt(file.compaction?.keepTail, DEFAULTS.compaction.keepTail, 'compaction.keepTail', warnings),
      reserveTokens: positiveInt(
        file.compaction?.reserveTokens,
        DEFAULTS.compaction.reserveTokens,
        'compaction.reserveTokens',
        warnings,
      ),
      pruneToolResults: file.compaction?.pruneToolResults ?? DEFAULTS.compaction.pruneToolResults,
      toolResultPruneThresholdChars: positiveInt(
        file.compaction?.toolResultPruneThresholdChars,
        DEFAULTS.compaction.toolResultPruneThresholdChars,
        'compaction.toolResultPruneThresholdChars',
        warnings,
      ),
      toolResultPruneHeadChars: positiveInt(
        file.compaction?.toolResultPruneHeadChars,
        DEFAULTS.compaction.toolResultPruneHeadChars,
        'compaction.toolResultPruneHeadChars',
        warnings,
      ),
      toolResultPruneTailChars: positiveInt(
        file.compaction?.toolResultPruneTailChars,
        DEFAULTS.compaction.toolResultPruneTailChars,
        'compaction.toolResultPruneTailChars',
        warnings,
      ),
    },
    multiAgent: {
      enabled: file.multiAgent?.enabled ?? DEFAULTS.multiAgent.enabled,
      maxConcurrent: positiveInt(
        file.multiAgent?.maxConcurrent,
        DEFAULTS.multiAgent.maxConcurrent,
        'multiAgent.maxConcurrent',
        warnings,
      ),
      maxDepth: positiveInt(file.multiAgent?.maxDepth, DEFAULTS.multiAgent.maxDepth, 'multiAgent.maxDepth', warnings),
    },
    memory: { enabled: file.memory?.enabled ?? DEFAULTS.memory.enabled },
    web: {
      search: {
        enabled: searchConfig?.enabled ?? DEFAULTS.web.search.enabled,
        provider: searchProvider as WebSearchConfig['provider'],
        baseUrl: searchBaseUrl,
        apiKeyEnv: searchApiKeyEnv,
        count: positiveInt(searchConfig?.count, DEFAULTS.web.search.count, 'web.search.count', warnings),
        maxQueries: Math.min(10, searchMaxQueries),
        requestsPerSecond: positiveInt(
          searchConfig?.requestsPerSecond,
          DEFAULTS.web.search.requestsPerSecond,
          'web.search.requestsPerSecond',
          warnings,
        ),
        timeoutMs: positiveInt(
          searchConfig?.timeoutMs,
          DEFAULTS.web.search.timeoutMs,
          'web.search.timeoutMs',
          warnings,
        ),
        summaryMaxChars: positiveInt(
          searchConfig?.summaryMaxChars,
          DEFAULTS.web.search.summaryMaxChars,
          'web.search.summaryMaxChars',
          warnings,
        ),
        maxRetries: positiveInt(
          searchConfig?.maxRetries,
          DEFAULTS.web.search.maxRetries,
          'web.search.maxRetries',
          warnings,
        ),
        retryDelayMs: positiveInt(
          searchConfig?.retryDelayMs,
          DEFAULTS.web.search.retryDelayMs,
          'web.search.retryDelayMs',
          warnings,
        ),
        cacheTtlMs: positiveInt(
          searchConfig?.cacheTtlMs,
          DEFAULTS.web.search.cacheTtlMs,
          'web.search.cacheTtlMs',
          warnings,
        ),
      },
    },
    server: {
      host: String(file.server?.host ?? DEFAULTS.server.host),
      port: positiveInt(file.server?.port, DEFAULTS.server.port, 'server.port', warnings),
      ...(normalizeToken(file.server?.token ?? process.env.PORTERAI_SERVER_TOKEN) === undefined
        ? {}
        : { token: normalizeToken(file.server?.token ?? process.env.PORTERAI_SERVER_TOKEN) }),
    },
    plugins: file.plugins ?? [],
    skillsDirs,
    mcpServers: file.mcpServers ?? [],
    instructions: file.instructions ?? DEFAULTS.instructions,
    logLevel,
  }

  config.apiKey = resolveApiKey(config)

  // 配置错误必须大声失败：这里只拦"一定会炸"的项。
  if (
    config.server.host !== '127.0.0.1' &&
    config.server.host !== 'localhost' &&
    config.server.host !== '::1' &&
    config.server.token === undefined
  ) {
    throw new HarnessError(
      'CONFIG_INVALID',
      `server.host=${config.server.host} 会暴露到网络，但未设置 server.token。` +
        '请设置 token（或 --token），或改回 127.0.0.1。',
    )
  }
  for (const server of config.mcpServers) {
    if (server.name.trim() === '' || server.command.trim() === '') {
      throw new HarnessError('CONFIG_INVALID', 'mcpServers 的每一项都必须有非空的 name 与 command')
    }
  }

  mkdirSync(config.stateDir, { recursive: true })
  return { config, warnings, sources }
}

/** 空字符串/空白 token 视为"未设置"：避免非回环地址在空 token 下被当成已鉴权。 */
function normalizeToken(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 供 `porterai init` 写出的最小配置。 */
export function starterConfig(): ConfigFile {
  return {
    provider: DEFAULTS.provider,
    model: DEFAULTS.model,
    baseUrl: DEFAULTS.baseUrl,
    apiKeyEnv: DEFAULTS.apiKeyEnv,
    sandbox: DEFAULTS.sandbox,
    approval: DEFAULTS.approval,
    maxSteps: DEFAULTS.maxSteps,
    compaction: { ...DEFAULTS.compaction },
    web: { search: { ...DEFAULTS.web.search } },
    multiAgent: { ...DEFAULTS.multiAgent },
    memory: { ...DEFAULTS.memory },
    server: { host: DEFAULTS.server.host, port: DEFAULTS.server.port },
    skillsDirs: ['skills'],
    instructions: [...DEFAULTS.instructions],
    plugins: [],
    mcpServers: [],
  }
}
