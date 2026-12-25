/**
 * PorterAI Harness · 多智能体工具
 *
 * 三组能力，九个工具：
 *   后台任务：bg_task / job_list / job_output / job_kill
 *   子代理：  subagent / wait_agent / list_agents / cancel_agent
 *   编排：    workflow（脚本里用 agent / parallel / pipeline 扇出）
 *
 * 这些工具和其他工具走**同一条流水线**：沙箱、审批、超时、落盘都自动生效。
 * 子代理不继承 subagent/workflow（由 runtime 控制），避免无限递归。
 */

import { ToolFailure, booleanArg, numberArg, stringArg, type ToolDefinition } from '../tools/types.js'
import { PROMPT_ORDERS, type PromptSection } from '../core/prompt.js'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { JobRegistry } from './jobs.js'
import type { SubagentRegistry } from './subagent.js'
import { runWorkflowScript } from './workflow.js'

/** 根会话在 multiAgent.enabled 时可见的工具名；`porterai prompt` 用它预览会话提示词。 */
export const MULTI_AGENT_TOOL_NAMES = [
  'bg_task',
  'job_list',
  'job_output',
  'job_kill',
  'subagent',
  'wait_agent',
  'list_agents',
  'cancel_agent',
  'workflow',
] as const

export const backgroundPromptSection: PromptSection = {
  name: 'tool:background',
  order: PROMPT_ORDERS.TOOL_BACKGROUND,
  text: (ctx) => {
    const tools = ctx.tools
    const jobTools = ['bg_task', 'job_list', 'job_output', 'job_kill'].filter((name) => tools.includes(name))
    if (jobTools.length === 0) return ''
    const lines = ['后台任务：']
    if (tools.includes('bg_task')) {
      lines.push('- 预计耗时较长且可与当前工作并行的工作用 bg_task；启动后记下任务 id，不要把“已启动”当成“已成功”。')
    }
    if (tools.includes('job_output')) {
      lines.push('- 需要结果时用 job_output 获取；等待时传 wait=true 和合理的 timeout_ms。等待超时后继续做独立工作或稍后再取，不要忙轮询。')
    }
    if (tools.includes('job_list')) {
      lines.push('- 需要确认任务状态或忘了 id 时用 job_list；不要猜测任务输出。')
    }
    if (tools.includes('job_kill')) {
      lines.push('- 不再需要的任务用 job_kill 取消；结束前收集相关任务的结果，若仍在运行必须在回答中明确说明，不能假设成功。')
    }
    return lines.join('\n')
  },
}

export const subagentPromptSection: PromptSection = {
  name: 'tool:subagent',
  order: PROMPT_ORDERS.TOOL_SUBAGENT,
  text: (ctx) => {
    const tools = ctx.tools
    const agentTools = ['subagent', 'wait_agent', 'list_agents', 'cancel_agent'].filter((name) => tools.includes(name))
    if (agentTools.length === 0) return ''
    const lines = ['子代理：']
    if (tools.includes('subagent')) {
      lines.push('- 只把边界清晰、可独立完成的调研/实现/审查交给子代理；普通小任务直接做。')
      lines.push('- subagent 默认 spawn 不继承当前上下文，fork=true 才继承；任务描述要自包含：目标、相关路径、约束和验收标准。')
      lines.push('- 多个互不依赖的子代理可以在同一轮启动；不要让它们修改同一文件/区域，集成前检查最终 diff 并运行相关测试。')
    }
    if (tools.includes('wait_agent')) {
      lines.push('- 启动后不要把“已启动”当成完成；用 wait_agent 收集结果（或等下一步开始时的完成通知），等待超时先做独立工作，最终整合并验证产出。')
    }
    if (tools.includes('list_agents')) {
      lines.push('- 需要查看进度或名称时用 list_agents。')
    }
    if (tools.includes('cancel_agent')) {
      lines.push('- 不再需要的子代理用 cancel_agent 取消。')
    }
    return lines.join('\n')
  },
}

export const workflowPromptSection: PromptSection = {
  name: 'tool:workflow',
  order: PROMPT_ORDERS.TOOL_WORKFLOW,
  text: (ctx) => {
    if (!ctx.tools.includes('workflow')) return ''
    const delegation = ctx.tools.includes('subagent') ? '用 subagent' : '用可用的委派工具'
    return [
      '工作流：',
      `- workflow 只用于用户明确要求工作流，或任务确实需要大规模多代理编排/扇出；一两件普通委派${delegation}。`,
      '- workflow 内每个 agent() 都会等待子代理完成；最终检查返回结果和实际产出，验证后再汇报。',
    ].join('\n')
  },
}

/** `porterai prompt` 在没有创建 root session 时也能预览多智能体指导。 */
export const multiPromptSections: readonly PromptSection[] = [
  backgroundPromptSection,
  subagentPromptSection,
  workflowPromptSection,
]

export interface MultiToolDeps {
  jobs: JobRegistry
  subagents: SubagentRegistry
  /** 当前深度（根 = 0）；达到上限时不再注册子代理工具 */
  depth: number
  maxDepth: number
}

/**
 * 等待一个 Promise，最多等 ms；超时返回 undefined。
 *
 * 必须清掉定时器：否则"等待成功"之后那个 100s 的 timer 还会吊着事件循环，
 * CLI/测试会看起来"跑完了但不退出"。
 */
function waitWithTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const timer = setTimeout(() => finish(() => resolve(undefined)), ms)
    const onAbort = (): void => finish(() => reject(new ToolFailure('TOOL_ABORTED', '等待已取消', 'AbortError')))
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    )
  })
}

export function createMultiTools(deps: MultiToolDeps): ToolDefinition[] {
  const backgroundTask: ToolDefinition = {
    name: 'bg_task',
    description:
      '在后台执行一条命令（构建、测试、安装依赖等）。立即返回任务 id；完成通知会在下一步自动出现，' +
      '也可以用 job_output 主动查看。适合耗时超过几十秒的操作。',
    category: 'agent',
    mutating: true,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令（Windows 用 PowerShell 语法）' },
        label: { type: 'string', description: '任务名，便于识别' },
        workdir: { type: 'string', description: '可选：任务工作目录，相对路径按当前工作目录解析' },
        timeout_ms: { type: 'integer', description: '可选：后台任务超时（毫秒）', minimum: 1 },
        sandbox_permissions: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: '可选：只对本次后台命令请求更宽沙箱权限；需要用户审批',
        },
        justification: { type: 'string', description: '可选：请求更宽 sandbox_permissions 时的一句话理由' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    paths: (args) => (typeof args.workdir === 'string' && args.workdir.trim() !== '' ? [args.workdir] : []),
    promptSections: [backgroundPromptSection],
    async execute(args, ctx) {
      const command = stringArg(args, 'command')
      const label = typeof args.label === 'string' && args.label !== '' ? args.label : undefined
      const timeoutMs = args.timeout_ms === undefined ? undefined : numberArg(args, 'timeout_ms')
      let workdir = ctx.cwd
      if (args.workdir !== undefined) {
        if (typeof args.workdir !== 'string' || args.workdir.trim() === '') {
          throw new ToolFailure('INVALID_ARGS', 'workdir 必须是非空字符串', 'InvalidArgsError')
        }
        workdir = resolve(ctx.cwd, args.workdir.trim())
        try {
          if (!statSync(workdir).isDirectory()) {
            throw new ToolFailure('INVALID_ARGS', `workdir 不是目录：${workdir}`, 'InvalidArgsError')
          }
        } catch (error) {
          if (error instanceof ToolFailure) throw error
          throw new ToolFailure('INVALID_ARGS', `workdir 不存在或不可访问：${workdir}`, 'InvalidArgsError')
        }
      }
      const job = deps.jobs.startCommand({
        command,
        cwd: workdir,
        ...(label === undefined ? {} : { label }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
      return `已启动后台任务 ${job.id}（${job.label}）。完成后你会收到通知；也可以先用 job_output 查看。`
    },
  }

  const jobList: ToolDefinition = {
    name: 'job_list',
    description: '列出所有后台任务及其状态。',
    category: 'agent',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    isConcurrencySafe: () => true,
    async execute() {
      const jobs = deps.jobs.list()
      if (jobs.length === 0) return '（没有后台任务）'
      return jobs
        .map((job) => `${job.id} [${job.status}] ${job.label}${job.output === '' ? '' : `：${firstLine(job.output)}`}`)
        .join('\n')
    },
  }

  const jobOutput: ToolDefinition = {
    name: 'job_output',
    description: '读取后台任务的输出。wait=true 时等它结束（建议配合 timeout_ms），否则立即返回当前状态。',
    category: 'agent',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id' },
        wait: { type: 'boolean', description: '是否等它结束（默认 false）' },
        timeout_ms: { type: 'integer', description: '等待上限（默认 30000ms）', minimum: 1 },
      },
      required: ['id'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    async execute(args, ctx) {
      const id = stringArg(args, 'id')
      const wait = booleanArg(args, 'wait', false)
      if (!wait) {
        const record = deps.jobs.get(id)
        if (record === undefined) throw new ToolFailure('UNKNOWN_JOB', `未知任务: ${id}`, 'JobNotFoundError')
        return `${record.id} [${record.status}] ${record.output || '（还没有输出）'}`
      }
      const timeoutMs = Math.min(110_000, Math.max(1, args.timeout_ms === undefined ? 30_000 : numberArg(args, 'timeout_ms')))
      const finished = await waitWithTimeout(deps.jobs.wait(id), timeoutMs, ctx.signal)
      const record = finished ?? deps.jobs.get(id)
      if (record === undefined) throw new ToolFailure('UNKNOWN_JOB', `未知任务: ${id}`, 'JobNotFoundError')
      return `${record.id} [${record.status}] ${record.output || '（还没有输出；仍在运行）'}`
    },
  }

  const jobKill: ToolDefinition = {
    name: 'job_kill',
    description: '终止一个后台任务（会杀进程树）。',
    category: 'agent',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '任务 id' } },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(args) {
      const id = stringArg(args, 'id')
      const ok = deps.jobs.kill(id)
      return ok ? `已请求终止 ${id}` : `找不到任务 ${id}`
    },
  }

  const tools: ToolDefinition[] = [backgroundTask, jobList, jobOutput, jobKill]

  if (deps.depth >= deps.maxDepth) return tools

  const subagentTool: ToolDefinition = {
    name: 'subagent',
    description:
      '启动一个子代理在后台执行独立任务。spawn（默认）给它干净上下文；fork=true 让它继承当前会话历史。' +
      '它会话独立、有自己的日志；用 wait_agent 取结果，或等完成通知。适合可并行的调研/实现/审查。',
    category: 'agent',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给子代理的完整任务描述（它看不到你的上下文，除非 fork）' },
        fork: { type: 'boolean', description: '是否继承当前会话历史（默认 false）' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    promptSections: [subagentPromptSection],
    async execute(args) {
      const task = stringArg(args, 'task')
      const record = deps.subagents.spawn({ task, fork: booleanArg(args, 'fork', false) })
      return `已启动子代理 ${record.name}（${record.fork ? 'fork' : 'spawn'}${
        record.sessionId === '' ? '' : `，会话 ${record.sessionId}`
      }）。用 wait_agent 取结果。`
    },
  }

  const waitAgent: ToolDefinition = {
    name: 'wait_agent',
    description:
      '等待子代理结束并返回结果。不传 name 时等所有子代理（有 timeout_ms 上限）。' +
      '等待期间父循环暂停；如果子代理任务很久，建议先用其他工具做别的事。',
    category: 'agent',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '子代理名，例如 agent-1' },
        timeout_ms: { type: 'integer', description: '等待上限（默认 100000ms）', minimum: 1 },
      },
      additionalProperties: false,
    },
    async execute(args, ctx) {
      const timeoutMs = Math.min(110_000, Math.max(1, args.timeout_ms === undefined ? 100_000 : numberArg(args, 'timeout_ms')))
      const names = args.name === undefined
        ? deps.subagents.list().map((agent) => agent.name)
        : [stringArg(args, 'name')]
      if (names.length === 0) throw new ToolFailure('UNKNOWN_AGENT', '还没有启动任何子代理', 'AgentNotFoundError')
      const waitAll = Promise.all(names.map(async (name) => await deps.subagents.wait(name)))
      const records = await waitWithTimeout(waitAll, timeoutMs, ctx.signal)
      if (records === undefined) {
        return `等待超时（${timeoutMs}ms）。子代理仍在后台运行：\n${names
          .map((name) => {
            const record = deps.subagents.get(name)
            return record === undefined ? `${name}（不存在）` : `${name} [${record.status}]`
          })
          .join('\n')}`
      }
      return records
        .map(
          (record) =>
            `${record.name} [${record.status}] 会话 ${record.sessionId} · 历史 ${record.history} 条消息\n${record.output}`,
        )
        .join('\n\n')
    },
  }

  const listAgents: ToolDefinition = {
    name: 'list_agents',
    description: '列出子代理及其状态（running / queued / done / failed / killed）。',
    category: 'agent',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    isConcurrencySafe: () => true,
    async execute() {
      const agents = deps.subagents.list()
      if (agents.length === 0) return '（没有子代理）'
      return agents
        .map(
          (agent) =>
            `${agent.name} [${agent.status}] ${agent.fork ? 'fork' : 'spawn'} · ${agent.task.slice(0, 60)}${
              agent.sessionId === '' ? '' : ` · ${agent.sessionId}`
            }`,
        )
        .join('\n')
    },
  }

  const cancelAgent: ToolDefinition = {
    name: 'cancel_agent',
    description: '取消一个仍在运行的子代理。',
    category: 'agent',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '子代理名' } },
      required: ['name'],
      additionalProperties: false,
    },
    async execute(args) {
      const name = stringArg(args, 'name')
      return deps.subagents.cancel(name) ? `已请求取消 ${name}` : `找不到子代理 ${name}`
    },
  }

  const workflowTool: ToolDefinition = {
    name: 'workflow',
    description:
      '执行一段编排脚本，用于大规模扇出。可用：agent(task)、parallel(thunks)、pipeline(items, ...stages)、log(msg)、phase(title)、args。' +
      '每个 agent() 启动一个子代理并等待它。脚本用 JS，顶层可用 await，最后 return 结果。',
    category: 'agent',
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'JS 脚本（不超过 20000 字符）' },
        args: { type: 'string', description: '可选的 JSON 参数，脚本里用 args 访问' },
      },
      required: ['script'],
      additionalProperties: false,
    },
    promptSections: [workflowPromptSection],
    async execute(args) {
      let parsedArgs: unknown = undefined
      if (typeof args.args === 'string' && args.args.trim() !== '') {
        try {
          parsedArgs = JSON.parse(args.args)
        } catch {
          parsedArgs = args.args
        }
      }
      const outcome = await runWorkflowScript(String(args.script), parsedArgs, {
        runAgent: async (task) => {
          const record = deps.subagents.spawn({ task, fork: false })
          const done = await deps.subagents.wait(record.name)
          return done.status === 'done' ? done.output : `[${done.status}] ${done.output}`
        },
      })
      return [
        `phases: ${outcome.phases.join(' → ') || '(无)'}`,
        `logs: ${outcome.logs.join(' | ') || '(无)'}`,
        `耗时: ${outcome.durationMs}ms`,
        `结果: ${formatValue(outcome.value)}`,
      ].join('\n')
    },
  }

  return [...tools, subagentTool, waitAgent, listAgents, cancelAgent, workflowTool]
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]?.slice(0, 120) ?? ''
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
