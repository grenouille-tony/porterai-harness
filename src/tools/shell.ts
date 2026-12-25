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
import { appendFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { ToolFailure, booleanArg, numberArg, stringArg, type ToolDefinition } from './types.js'
import { PROMPT_ORDERS } from '../core/prompt.js'
import { spillFilePath } from '../security/spill.js'
import type { JobRegistry } from '../multi/jobs.js'

export interface ShellResult {
  code: number | null
  output: string
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  truncated: boolean
  durationMs: number
  shell: string
  spillPath?: string
}

export interface RunShellOptions {
  command: string
  cwd: string
  signal?: AbortSignal
  timeoutMs?: number
  env?: Record<string, string>
  maxOutputChars?: number
  spillPath?: string
  onOutput?: (text: string) => void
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
    let stdout = ''
    let stderr = ''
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
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs: Date.now() - startedAt,
        shell: invocation.label,
      })
      return
    }

    const append = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      if (text === '') return
      if (options.spillPath !== undefined) {
        try {
          appendFileSync(options.spillPath, text, 'utf8')
        } catch {
          // 落盘失败不能让命令本身失败；尾部输出仍然保留在结果里。
        }
      }
      try {
        options.onOutput?.(text)
      } catch {
        // 流式观察者失败不影响命令继续执行。
      }
      if (stream === 'stdout') {
        stdout += text
        if (stdout.length > limit) {
          stdout = stdout.slice(stdout.length - limit)
          truncated = true
        }
      } else {
        stderr += text
        if (stderr.length > limit) {
          stderr = stderr.slice(stderr.length - limit)
          truncated = true
        }
      }
    }
    child.stdout?.on('data', (chunk: Buffer) => append('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => append('stderr', chunk))

    let timer: NodeJS.Timeout | undefined
    let abortTimer: NodeJS.Timeout | undefined
    const finish = (result: { code: number | null; timedOut: boolean; aborted: boolean }): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (abortTimer !== undefined) clearTimeout(abortTimer)
      options.signal?.removeEventListener('abort', onAbort)
      if (options.spillPath !== undefined && !truncated) {
        try {
          rmSync(options.spillPath, { force: true })
        } catch {
          // 临时文件清理失败不影响命令结果。
        }
      }
      const combined = `${stdout}${stderr === '' ? '' : `\n[stderr]\n${stderr}`}`
      resolvePromise({
        ...result,
        output: combined,
        stdout,
        stderr,
        truncated,
        durationMs: Date.now() - startedAt,
        shell: invocation.label,
        ...(options.spillPath !== undefined && truncated ? { spillPath: options.spillPath } : {}),
      })
    }
    const onAbort = (): void => {
      aborted = true
      killTree(child.pid, child)
      // Windows 的 taskkill 是异步的；等 close 事件再结算，避免调用方清理目录时进程还占着 cwd。
      abortTimer = setTimeout(() => finish({ code: null, timedOut, aborted }), 2_000)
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
        finish({ code: null, timedOut, aborted })
      }, options.timeoutMs)
    }

    child.on('error', (error: NodeJS.ErrnoException) => {
      append('stderr', Buffer.from(`\n[spawn error] ${error.message}`, 'utf8'))
      finish({ code: null, timedOut, aborted })
    })
    child.on('close', (code: number | null) => {
      finish({ code, timedOut, aborted })
    })
  }).then((result) => {
    const suffix: string[] = []
    if (result.timedOut) suffix.push('[已超时终止]')
    if (result.aborted) suffix.push('[已取消]')
    if (result.truncated) {
      if (result.spillPath !== undefined) {
        const rel = relative(options.cwd, result.spillPath)
        suffix.push(`[输出已截断，完整输出：${rel === '' || rel.startsWith('..') ? result.spillPath : rel}]`)
      } else {
        suffix.push('[输出已截断，完整内容可落盘后用 read_file 读取]')
      }
    }
    return {
      ...result,
      output: `${result.output.trim() || '(无输出)'}${suffix.length > 0 ? `\n${suffix.join(' ')}` : ''}`,
    }
  })
}

export const runCmdTool: ToolDefinition = {
  name: 'run_cmd',
  description:
    '执行一条 shell 命令并返回退出码与输出（Windows 用 PowerShell 语法，其它平台用 bash）。' +
    '每次调用都是新进程；切换目录请用 workdir，不要用 cd 代替。' +
    '用于构建、测试、git 等；文件读写请优先用专用工具。危险命令会被策略拒绝或转人工审批。',
  category: 'shell',
  mutating: true,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的命令' },
      description: { type: 'string', description: '可选：5-10 个词说明这条命令做什么，用于 UI 和轨迹' },
      workdir: { type: 'string', description: '可选：命令的工作目录，相对路径按当前工作目录解析；不会改变会话 cwd' },
      timeout_ms: { type: 'integer', description: '可选：本条命令的超时（毫秒），默认由流水线控制', minimum: 1 },
      run_in_background: { type: 'boolean', description: '可选：后台执行并立即返回 job id；用 job_output 查看结果' },
      sandbox_permissions: {
        type: 'string',
        enum: ['read-only', 'workspace-write', 'danger-full-access'],
        description: '可选：只对本次命令请求更宽沙箱权限；需要用户审批',
      },
      justification: {
        type: 'string',
        description: '可选：请求更宽 sandbox_permissions 时的一句话理由',
      },
    },
    required: ['command'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.workdir === 'string' && args.workdir.trim() !== '' ? [args.workdir] : []),
  promptSections: [{
    name: 'tool:shell',
    order: PROMPT_ORDERS.TOOL_SHELL,
    text: (ctx) => {
      if (!ctx.tools.includes('run_cmd')) return ''
      const lines = [
        '命令执行：',
        '- 执行 shell 命令使用 `run_cmd`。',
        '- 调用时提供 description（简要说明）和 workdir（替代 cd）；长任务可用 run_in_background 启动为 job。',
        '- 只有命令确实被沙箱拒绝时，才对本次调用请求 sandbox_permissions，并同时提供 justification；批准只对本次命令有效，不会改变会话沙箱。',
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
    const description = typeof args.description === 'string' && args.description.trim() !== ''
      ? args.description.trim()
      : undefined
    const workdir = resolveWorkdir(args.workdir, ctx.cwd)
    const background = booleanArg(args, 'run_in_background', false)
    const label = description ?? `命令：${command.slice(0, 80)}`
    const spillPath = ctx.callId === undefined
      ? undefined
      : spillFilePath({ dir: ctx.spillDir, sessionId: ctx.sessionId, callId: ctx.callId }, '.shell')

    if (background) {
      if (ctx.jobs === undefined) {
        throw new ToolFailure('BACKGROUND_UNAVAILABLE', '后台任务不可用：当前会话没有 JobRegistry', 'JobError')
      }
      const job = ctx.jobs.startCommand({
        command,
        cwd: workdir,
        label,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(spillPath === undefined ? {} : { spillPath }),
      })
      return `已启动后台任务 ${job.id}（${job.label}）。完成后你会收到通知；也可以先用 job_output 查看。`
    }

    if (ctx.jobs !== undefined) {
      const job = ctx.jobs.startCommand({
        command,
        cwd: workdir,
        label,
        ...(spillPath === undefined ? {} : { spillPath }),
      })
      const budget = ctx.config.toolTimeoutMs
      const requested = timeoutMs ?? budget
      const target = Math.min(requested, budget)
      const margin = Math.min(1_000, Math.floor(target * 0.1))
      const waitMs = Math.max(1, target - margin)
      const waited = await waitForJob(ctx.jobs, job.id, waitMs, ctx.signal)
      if (waited.aborted) {
        ctx.jobs.kill(job.id)
        throw new ToolFailure('TOOL_ABORTED', '命令已被取消', 'AbortError')
      }
      if (waited.timedOut) {
        const record = ctx.jobs.get(job.id)
        return {
          content:
            `[still running after ${waitMs}ms; moved to background job ${job.id}]\n` +
            `${record?.output || '（尚未输出；请用 job_output 查看）'}`,
          metadata: { jobId: job.id, promoted: true },
        }
      }
      const record = ctx.jobs.get(job.id)
      if (record === undefined) throw new ToolFailure('TOOL_FAILED', '后台任务记录丢失', 'JobError')
      record.notified = true
      if (record.status === 'failed') {
        throw new ToolFailure('SPAWN_FAILED', record.error ?? record.output, 'SpawnError')
      }
      return record.spillPath === undefined
        ? record.output
        : { content: record.output, metadata: { fullOutputPath: record.spillPath } }
    }

    const result = await runShell({
      command,
      cwd: workdir,
      signal: ctx.signal,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(spillPath === undefined ? {} : { spillPath }),
    })
    if (result.aborted) throw new ToolFailure('TOOL_ABORTED', '命令已被取消', 'AbortError')
    if (result.timedOut) {
      throw new ToolFailure('TOOL_TIMEOUT', `命令超时，已终止：\n${result.output}`, 'ToolTimeoutError')
    }
    if (result.code === null) {
      throw new ToolFailure('SPAWN_FAILED', result.output, 'SpawnError')
    }
    const content = `退出码: ${result.code}（${result.shell}，${result.durationMs}ms）\n${result.output}`
    return result.spillPath === undefined
      ? content
      : { content, metadata: { fullOutputPath: result.spillPath } }
  },
}

function resolveWorkdir(value: unknown, cwd: string): string {
  if (value === undefined) return cwd
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolFailure('INVALID_ARGS', 'workdir 必须是非空字符串', 'InvalidArgsError')
  }
  const resolved = resolve(cwd, value.trim())
  try {
    if (!statSync(resolved).isDirectory()) {
      throw new ToolFailure('INVALID_ARGS', `workdir 不是目录：${resolved}`, 'InvalidArgsError')
    }
  } catch (error) {
    if (error instanceof ToolFailure) throw error
    throw new ToolFailure('INVALID_ARGS', `workdir 不存在或不可访问：${resolved}`, 'InvalidArgsError')
  }
  return resolved
}

function waitForJob(
  jobs: JobRegistry,
  id: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ timedOut: boolean; aborted: boolean }> {
  return new Promise((resolvePromise) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (result: { timedOut: boolean; aborted: boolean }): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolvePromise(result)
    }
    const onAbort = (): void => {
      jobs.kill(id)
      finish({ timedOut: false, aborted: true })
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    timer = setTimeout(() => finish({ timedOut: true, aborted: false }), timeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })
    jobs.wait(id).then(
      () => finish({ timedOut: false, aborted: false }),
      () => finish({ timedOut: false, aborted: false }),
    )
  })
}
