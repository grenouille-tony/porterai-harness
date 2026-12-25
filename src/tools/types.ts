/**
 * PorterAI Harness · 工具体契约
 *
 * 三条约定（也是与普通"函数调用"的区别）：
 *   1. **失败带错误码**：`ToolFailure(code, message)`，错误码会进 `tool/result` 事件；
 *   2. **工具不知道沙箱与审批**：它们只管执行；拦不拦是流水线（core/pipeline.ts）的事；
 *   3. **变更类工具要过观测门禁**：写前必读，由工具体自己检查（Observation）。
 *
 * `isConcurrencySafe` 只有明确返回 true 才进并行组；未声明 = 独占（宁慢不乱）。
 */

import type { HarnessConfig } from '../core/config.js'
import type { Logger } from '../core/logger.js'
import type { PromptSection } from '../core/prompt.js'
import type { ImagePart, QuestionItem } from '../core/types.js'
import type { QuestionOutcome } from '../interaction/questions.js'
import type { TodoBoard } from '../core/todo.js'
import type { Observations } from '../security/observation.js'
import type { SandboxMode } from '../security/sandbox.js'
import type { WebSearchProvider } from '../web/types.js'
import type { WebService } from '../web/service.js'
import type { JobRegistry } from '../multi/jobs.js'

export class ToolFailure extends Error {
  readonly code: string
  readonly infoName: string

  constructor(code: string, message: string, infoName = 'ToolError') {
    super(message)
    this.name = 'ToolFailure'
    this.code = code
    this.infoName = infoName
  }
}

export interface MemoryHit {
  sessionId: string
  role: string
  snippet: string
  score?: number
}

export interface MemorySearch {
  search(query: string, limit?: number): MemoryHit[]
}

/** 目标句柄：由 goal 驱动注入，工具只看到"更新状态"这一件事。 */
export interface GoalHandle {
  id: string
  objective: string
  status: 'active' | 'paused' | 'blocked' | 'complete'
  update(status: 'active' | 'paused' | 'blocked' | 'complete', note?: string): void
}

export interface ToolContext {
  cwd: string
  sessionId: string
  mode: SandboxMode
  observations: Observations
  signal: AbortSignal
  workspace: string
  stateDir: string
  spillDir: string
  todos: TodoBoard
  logger: Logger
  config: HarnessConfig
  memory?: MemorySearch
  /** 技能正文加载器（由 skill 工具使用） */
  loadSkill?: (name: string) => string | undefined
  skillNames?: readonly string[]
  goal?: GoalHandle
  /** 可选的共享搜索 provider；没有时 web_search 会按当前配置临时创建 */
  webSearch?: WebSearchProvider
  /** 共享 web 服务；没有时工具会按当前配置临时创建 provider */
  web?: WebService
  /** 当前轮最近的用户任务，供搜索等工具作为原始问题上下文 */
  latestUserQuestion?: string
  /** 当前工具调用 id，供工具生成稳定的落盘文件名 */
  callId?: string
  /** 会话级后台任务注册表；run_cmd 可用于超时转后台任务 */
  jobs?: JobRegistry
  /**
   * 向用户提问并等人回答（仅在根会话提供；子代理不提供 = 不能直接问用户）。
   * 通道缺失、超时、取消都在返回值里表达，不抛异常。
   */
  askUser?: (questions: readonly QuestionItem[], signal: AbortSignal) => Promise<QuestionOutcome>
}

export type ToolCategory = 'fs' | 'shell' | 'web' | 'agent' | 'memory' | 'plan' | 'mcp' | 'interaction' | 'other'

export interface ToolDefinition {
  name: string
  description: string
  /** JSON Schema 片段（type: 'object'） */
  parameters: Record<string, unknown>
  /** 是否修改磁盘/外部状态。沙箱与严格审批据此判断 */
  mutating?: boolean
  /** 从参数里取出它要碰的路径，交给沙箱策略检查 */
  paths?: (args: Record<string, unknown>) => string[]
  /** 只有明确返回 true 才允许与其它调用并发 */
  isConcurrencySafe?: (args: Record<string, unknown>) => boolean
  /** 单次执行预算（毫秒）；未声明时用流水线默认的 toolTimeoutMs。等人回答的交互工具需要声明更长的预算 */
  timeoutMs?: number
  category?: ToolCategory
  /** 工具可见时随请求注入的系统提示词段落（DSH/Pi 风格：工具拥有自己的 guidance）。 */
  promptSections?: readonly PromptSection[]
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string | ToolOutput>
}

export interface ToolOutput {
  content: string
  /** 附在工具结果里的图片块；模型可见（视觉模型）且会写入 tool/result 事件 */
  images?: ImagePart[]
  metadata?: Record<string, unknown>
}

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export function toToolSpecs(tools: readonly ToolDefinition[]): ToolSpec[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
}

/** 参数读取助手：类型不对就抛带错误码的失败（流水线会把消息交给模型）。 */
export function stringArg(args: Record<string, unknown>, key: string, options: { allowEmpty?: boolean } = {}): string {
  const value = args[key]
  if (typeof value !== 'string' || (value === '' && options.allowEmpty !== true)) {
    throw new ToolFailure('INVALID_ARGS', `参数 ${key} 必须是非空字符串`, 'InvalidArgsError')
  }
  return value
}

export function numberArg(args: Record<string, unknown>, key: string): number {
  const value = args[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolFailure('INVALID_ARGS', `参数 ${key} 必须是数字`, 'InvalidArgsError')
  }
  return value
}

export function booleanArg(args: Record<string, unknown>, key: string, fallback = false): boolean {
  const value = args[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new ToolFailure('INVALID_ARGS', `参数 ${key} 必须是布尔值`, 'InvalidArgsError')
  }
  return value
}
