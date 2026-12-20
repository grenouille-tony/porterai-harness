/**
 * PorterAI Harness · 工作流脚本
 *
 * 模型写一段 JS，用 `agent()` / `parallel()` / `pipeline()` / `phase()` 扇出子代理。
 * 这是"一个提示词管十个子任务"的编排层；每个 `agent()` 都走子代理注册表，
 * 因此继承并发上限、日志隔离与取消语义。
 *
 * ⚠️ node:vm 不是安全沙箱（能逃逸）。只允许**模型自己写的脚本**在本地使用；
 * 不要把它暴露给不可信输入。真正的隔离需要独立进程 + 权限收紧。
 * 即便这样，仍然限制脚本长度、执行时间与并行数，避免误伤主机。
 */

import { createContext, runInContext } from 'node:vm'

export interface WorkflowHost {
  runAgent(task: string): Promise<string>
}

export interface WorkflowOutcome {
  value: unknown
  logs: string[]
  phases: string[]
  durationMs: number
}

export interface WorkflowOptions {
  timeoutMs?: number
  maxScriptChars?: number
  /** 同时最多跑几个 agent()（默认 6） */
  maxParallel?: number
}

export async function runWorkflowScript(
  script: string,
  args: unknown,
  host: WorkflowHost,
  options: WorkflowOptions = {},
): Promise<WorkflowOutcome> {
  const maxScriptChars = options.maxScriptChars ?? 20_000
  if (typeof script !== 'string' || script.trim() === '') throw new Error('workflow: script 不能为空')
  if (script.length > maxScriptChars) throw new Error(`workflow: 脚本超过 ${maxScriptChars} 字符上限`)

  const logs: string[] = []
  const phases: string[] = []
  const startedAt = Date.now()
  const maxParallel = Math.max(1, options.maxParallel ?? 6)
  let active = 0
  const queue: Array<() => void> = []

  const withSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= maxParallel) await new Promise<void>((resolve) => queue.push(resolve))
    active += 1
    try {
      return await fn()
    } finally {
      active -= 1
      const next = queue.shift()
      if (next !== undefined) next()
    }
  }

  const sandbox = {
    args,
    log: (message: unknown) => logs.push(String(message)),
    phase: (title: unknown) => phases.push(String(title)),
    agent: async (task: unknown) => await withSlot(async () => await host.runAgent(String(task))),
    parallel: async (thunks: unknown[]) =>
      await Promise.all(
        thunks.map(async (thunk) => await withSlot(async () => await (thunk as () => Promise<unknown>)())),
      ),
    pipeline: async (items: unknown[], ...stages: unknown[]) => {
      const results: unknown[] = []
      for (const item of items) {
        let value: unknown = item
        for (const stage of stages) {
          value = await (stage as (value: unknown, item: unknown) => Promise<unknown>)(value, item)
        }
        results.push(value)
      }
      return results
    },
  }
  const context = createContext(sandbox)
  const wrapped = `(async () => {\n${script}\n})()`
  const value = await runInContext(wrapped, context, {
    timeout: options.timeoutMs ?? 120_000,
    filename: 'porterai-workflow.js',
  })
  return { value: normalizeValue(value), logs, phases, durationMs: Date.now() - startedAt }
}

/**
 * vm 里返回的对象属于另一个 realm：数组/对象原型与本进程不同，
 * 会让 deepStrictEqual、instanceof Array 等判断意外失败。做一次结构化克隆归一化。
 */
function normalizeValue(value: unknown): unknown {
  try {
    return structuredClone(value)
  } catch {
    return value
  }
}
