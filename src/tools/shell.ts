/**
 * PorterAI Harness · 命令执行
 *
 * Windows 优先 PowerShell 7（pwsh），没有则回退系统自带 powershell.exe（5.1）；
 * 其它平台用 bash -lc。命令在**工作目录**里跑，输出有上限，超时/取消会杀进程树。
 *
 * 安全边界不在这里：`run_cmd` 声明为 mutating，read-only 沙箱会拒绝；
 * 危险命令由 commandPolicy 拒绝或转审批。工具只负责"正确地执行与终止"。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ToolFailure, numberArg, stringArg, type ToolDefinition } from './types.js'
import { PROMPT_ORDERS } from '../core/prompt.js'

export interface ShellResult {
  code: number | null
  output: string
  timedOut: boolean
  aborted: boolean
  truncated: boolean
  durationMs: number
  shell: string
}

export interface RunShellOptions {
  command: string
  cwd: string
  signal?: AbortSignal
  timeoutMs?: number
  env?: Record<string, string>
  maxOutputChars?: number
}

const OUTPUT_LIMIT = 256 * 1024

function onPath(executable: string): boolean {
  const raw = process.env.PATH ?? process.env.Path ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of raw.split(separator)) {
    if (dir === '') continue
    for (const extension of extensions) {
      if (existsSync(join(dir, executable + extension))) return true
    }
  }
  return false
}

export function resolveShell(command: string): { file: string; argv: string[]; label: string } {
  if (process.platform === 'win32') {
    const file = onPath('pwsh') ? 'pwsh' : 'powershell'
    return { file, argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], label: file }
  }
  return { file: 'bash', argv: ['-lc', command], label: 'bash' }
}

function killTree(pid: number | undefined, child: ReturnType<typeof spawn>): void {
  if (pid === undefined) {
    child.kill()
    return
  }
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      child.kill()
    }
    return
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // 进程可能已经退出。
  }
}

export async function runShell(options: RunShellOptions): Promise<ShellResult> {
  const startedAt = Date.now()
  const invocation = resolveShell(options.command)
  const limit = options.maxOutputChars ?? OUTPUT_LIMIT

  return await new Promise<ShellResult>((resolvePromise) => {
    let output = ''
    let truncated = false
    let timedOut = false
    let aborted = false
    let settled = false
    let child: ReturnType<typeof spawn>

    try {
      child = spawn(invocation.file, invocation.argv, {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}), PORTERAI_SESSION_CWD: options.cwd },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      resolvePromise({
        code: null,
        output: `无法启动 ${invocation.label}（${code ?? 'spawn failed'}）：${error instanceof Error ? error.message : String(error)}`,
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs: Date.now() - startedAt,
        shell: invocation.label,
      })
      return
    }

    const append = (chunk: Buffer): void => {
      if (output.length >= limit) {
        truncated = true
        return
      }
      output += chunk.toString('utf8')
      if (output.length > limit) {
        output = output.slice(0, limit)
        truncated = true
      }
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    let timer: NodeJS.Timeout | undefined
    const finish = (result: { code: number | null; output: string; timedOut: boolean; aborted: boolean }): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolvePromise({ ...result, truncated, durationMs: Date.now() - startedAt, shell: invocation.label })
    }
    const onAbort = (): void => {
      aborted = true
      killTree(child.pid, child)
      finish({ code: null, output, timedOut, aborted })
    }
    if (options.signal?.aborted === true) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killTree(child.pid, child)
        finish({ code: null, output, timedOut, aborted })
      }, options.timeoutMs)
    }

    child.on('error', (error: NodeJS.ErrnoException) => {
      append(Buffer.from(`\n[spawn error] ${error.message}`, 'utf8'))
      finish({ code: null, output, timedOut, aborted })
    })
    child.on('close', (code: number | null) => {
      finish({ code, output, timedOut, aborted })
    })
  }).then((result) => {
    const suffix: string[] = []
    if (result.timedOut) suffix.push('[已超时终止]')
    if (result.aborted) suffix.push('[已取消]')
    if (result.truncated) suffix.push('[输出已截断，完整内容可落盘后用 read_file 读取]')
    return {
      ...result,
      output: `${result.output.trim() || '(无输出)'}${suffix.length > 0 ? `\n${suffix.join(' ')}` : ''}`,
    }
  })
}

export const runCmdTool: ToolDefinition = {
  name: 'run_cmd',
  description:
    '在工作目录执行一条命令并返回退出码与输出（Windows 用 PowerShell 语法，其它平台用 bash）。' +
    '用于构建、测试、git 等；文件读写请优先用专用工具。危险命令会被策略拒绝或转人工审批。',
  category: 'shell',
  mutating: true,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的命令' },
      timeout_ms: { type: 'integer', description: '可选：本条命令的超时（毫秒），默认由流水线控制', minimum: 1 },
    },
    required: ['command'],
    additionalProperties: false,
  },
  promptSections: [{
    name: 'tool:shell',
    order: PROMPT_ORDERS.TOOL_SHELL,
    text: (ctx) => {
      if (!ctx.tools.includes('run_cmd')) return ''
      const lines = [
        '命令执行：',
        '- 执行 shell 命令使用 `run_cmd`。',
        '- 先读退出码和输出：退出码非零就是失败，不要当成成功；从 stderr/输出定位原因，修正命令或代码，不要原样重复同一个失败调用。',
        '- 超时（TOOL_TIMEOUT）时先缩小范围、拆分命令或减少工作量；确实需要更长时间时再合理提高 timeout_ms，不要机械重试。',
      ]
      const readers = ['read_file', 'grep'].filter((name) => ctx.tools.includes(name))
      lines.push(
        readers.length === 0
          ? '- 输出被截断或提示已落盘时，按提示读取完整输出中需要的片段，不要猜测被截断的内容。'
          : `- 输出被截断或提示已落盘时，按提示用 ${readers.join(' 或 ')} 读取完整输出中需要的片段，不要猜测被截断的内容。`,
      )
      if (ctx.tools.includes('bg_task')) {
        lines.push('- 预计耗时很长且可以后台运行的工作，用 bg_task 启动，避免前台超时。')
      }
      return lines.join('\n')
    },
  }],
  async execute(args, ctx) {
    const command = stringArg(args, 'command')
    const timeoutMs = args.timeout_ms === undefined ? undefined : numberArg(args, 'timeout_ms')
    const result = await runShell({
      command,
      cwd: ctx.cwd,
      signal: ctx.signal,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })
    if (result.aborted) throw new ToolFailure('TOOL_ABORTED', '命令已被取消', 'AbortError')
    if (result.timedOut) {
      throw new ToolFailure('TOOL_TIMEOUT', `命令超时，已终止：\n${result.output}`, 'ToolTimeoutError')
    }
    if (result.code === null) {
      throw new ToolFailure('SPAWN_FAILED', result.output, 'SpawnError')
    }
    return `退出码: ${result.code}（${result.shell}，${result.durationMs}ms）\n${result.output}`
  },
}
