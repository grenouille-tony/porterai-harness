/**
 * CLI · run / chat / resume
 *
 * 三种入口共用同一个 `executeTurn`：流式增量、工具 trace、压缩提示、用量统计
 * 完全一致。所以"CLI 里看到的"就是"Web 里看到的"（只是渲染方式不同）。
 */

import { createInterface } from 'node:readline/promises'
import type { LoopHooks, TurnResult } from '../../core/loop.js'
import type { Phase, ToolExecution } from '../../core/pipeline.js'
import type { SessionRuntime } from '../../runtime.js'
import type { CliOptions } from '../args.js'
import { createApp, installApprovalChannel, installQuestionChannel, printBootLine, printError } from '../context.js'
import { firstLine, formatCacheHit, formatDuration, formatCount, ui, warn } from '../ui.js'

export interface ExecutedTurn {
  result: TurnResult
  durationMs: number
}

export function hooksForTerminal(options: CliOptions): LoopHooks {
  let streamed = false
  let reasoningStreamed = false
  const endStream = (): void => {
    if (!streamed) return
    process.stdout.write('\n')
    streamed = false
  }
  const endReasoning = (): void => {
    if (!reasoningStreamed) return
    process.stdout.write('\n')
    reasoningStreamed = false
  }
  return {
    onStep: (turn, step) => {
      if (options.json) return
      endReasoning()
      endStream()
      console.log(ui.dim(`\n▸ turn ${turn} · step ${step}`))
    },
    onReasoningDelta: (delta) => {
      if (options.json) return
      if (!reasoningStreamed) {
        process.stdout.write(ui.dim('\n  ✎ 思考 '))
        reasoningStreamed = true
      }
      process.stdout.write(ui.dim(delta))
    },
    onAssistantDelta: (delta) => {
      if (options.json) return
      endReasoning()
      if (!streamed) {
        process.stdout.write('\n')
        streamed = true
      }
      process.stdout.write(delta)
    },
    onToolCall: (call) => {
      if (options.json) return
      endReasoning()
      endStream()
      console.log(ui.dim(`  → ${call.name} ${argsPreview(call.args)}`))
    },
    onToolResult: (call, outcome) => {
      if (options.json) return
      endReasoning()
      const icon = outcome.isError ? ui.red('✗') : ui.green('✓')
      const ms = outcome.durationMs === undefined ? '' : ` ${outcome.durationMs}ms`
      console.log(`  ${icon} ${call.name}${ms} · ${firstLine(outcome.content, 100)}`)
    },
    onCompaction: (record) => {
      if (options.json) return
      endReasoning()
      endStream()
      console.log(
        ui.yellow(
          `  ✂ 压缩 ${record.shadowedSeqs.length} 个节点：${formatCount(record.beforeTokens)} → ${formatCount(record.afterTokens)} token`,
        ),
      )
    },
  }
}

function phaseHook(options: CliOptions): ((phase: Phase, exec: ToolExecution, detail?: string) => void) | undefined {
  if (!options.verbose) return undefined
  return (phase, exec, detail) => {
    console.log(ui.gray(`    · ${phase.padEnd(11)} ${exec.tool.name}${detail === undefined ? '' : ` — ${detail}`}`))
  }
}

export async function executeTurn(runtime: SessionRuntime, task: string, options: CliOptions): Promise<ExecutedTurn> {
  const startedAt = Date.now()
  const onPhase = phaseHook(options)
  const result = await runtime.run(task, {
    hooks: hooksForTerminal(options),
    ...(onPhase === undefined ? {} : { onPhase }),
  })
  return { result, durationMs: Date.now() - startedAt }
}

export function printTurnFooter(executed: ExecutedTurn): void {
  const { result, durationMs } = executed
  const estimated = result.usage.estimated === true ? '≈' : ''
  const cache = formatCacheHit(result.usage)
  const usage = `输入 ${estimated}${formatCount(result.usage.input)} / 输出 ${estimated}${formatCount(result.usage.output)} token${cache === '' ? '' : ` · ${cache}`}`
  const ended =
    result.ended.kind === 'completed'
      ? ui.green('完成')
      : result.ended.kind === 'error'
        ? ui.red(`错误：${result.ended.message}`)
        : ui.yellow(result.ended.kind === 'aborted' ? `中止（${result.ended.reason}）` : result.ended.kind)
  console.log(`\n${ui.dim('─'.repeat(56))}`)
  console.log(`${ended} · ${result.steps} 步 · ${usage} · ${formatDuration(durationMs)}`)
}

export async function commandRun(options: CliOptions, task: string): Promise<number> {
  const context = await createApp(options)
  installApprovalChannel(context.app, options)
  installQuestionChannel(context.app, options)
  let runtime: SessionRuntime | undefined
  let interrupts = 0
  const onSigint = (): void => {
    interrupts += 1
    if (runtime?.isRunning === true) {
      runtime.cancel()
      console.error(ui.yellow('\n已请求取消（再按一次 Ctrl+C 强制退出）'))
      if (interrupts >= 2) process.exit(130)
    } else {
      process.exit(130)
    }
  }
  process.on('SIGINT', onSigint)
  try {
    runtime = options.session === undefined ? await context.app.createSession() : await context.app.openSession(options.session)
    printBootLine(context)
    console.log(ui.dim(`session ${runtime.id}`))
    const tail = runtime.session.openTail()
    if (tail !== null) {
      warn(`会话停在第 ${tail.turn} 轮（未闭合），正在补记 ${tail.pending.length} 条结果...`)
      for (const event of runtime.session.repair()) {
        console.log(ui.dim(`  + #${event.seq} ${event.type}`))
      }
    }
    const executed = await executeTurn(runtime, task, options)
    printTurnFooter(executed)
    return executed.result.ended.kind === 'error' ? 1 : 0
  } catch (error) {
    printError(error)
    return 1
  } finally {
    process.removeListener('SIGINT', onSigint)
    await runtime?.close()
    await context.app.close()
  }
}

export async function commandResume(options: CliOptions, id: string, task: string): Promise<number> {
  if (!options.json) console.log(ui.dim(`恢复会话 ${id}...`))
  return await commandRun(
    { ...options, session: id },
    task.trim() === '' ? '继续上一个任务。先检查当前进度，再决定下一步。' : task,
  )
}

export async function commandChat(options: CliOptions): Promise<number> {
  const context = await createApp(options)
  installApprovalChannel(context.app, options)
  installQuestionChannel(context.app, options)
  let runtime = await context.app.createSession()
  printBootLine(context)
  console.log(ui.dim(`session ${runtime.id} · /help 查看命令，/exit 退出`))

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true })
  let interruptCount = 0
  const onSigint = (): void => {
    if (runtime.isRunning) {
      runtime.cancel()
      console.error(ui.yellow('\n已请求取消当前轮次'))
      return
    }
    interruptCount += 1
    if (interruptCount >= 2) {
      rl.close()
      return
    }
    console.error(ui.dim('\n（再按一次 Ctrl+C 退出）'))
  }
  process.on('SIGINT', onSigint)

  try {
    while (true) {
      let line: string
      try {
        line = (await rl.question(ui.cyan('\n你 › '))).trim()
      } catch {
        break
      }
      if (line === '') continue
      if (line.startsWith('/')) {
        const command = line.split(/\s+/, 1)[0] ?? ''
        if (command === '/new') {
          await runtime.close()
          runtime = await context.app.createSession()
          console.log(ui.dim(`新会话 ${runtime.id}`))
          continue
        }
        if (command === '/exit' || command === '/quit') break
        if (command === '/help') {
          console.log(
            [
              '/new          新建会话',
              '/session      显示当前会话 id',
              '/prompt       显示系统提示词分段与正文',
              '/sessions     列出会话',
              '/cancel       取消当前轮次',
              '/exit         退出',
            ].join('\n'),
          )
          continue
        }
        if (command === '/session') {
          console.log(runtime.id)
          continue
        }
        if (command === '/sessions') {
          for (const summary of context.app.listSessions().slice(0, 20)) {
            console.log(`${summary.id}  ${summary.title}  (${summary.turns} turns, ${summary.lastStatus})`)
          }
          continue
        }
        if (command === '/prompt') {
          const assembly = runtime.promptAssembly()
          console.log(assembly.sections.map((section) => `${String(section.order).padStart(3)} ${section.name.padEnd(14)} ${section.chars}`).join('\n'))
          console.log(ui.dim('─'.repeat(56)))
          console.log(assembly.text)
          continue
        }
        if (command === '/cancel') {
          console.log(runtime.cancel() ? '已请求取消' : '当前没有运行中的轮次')
          continue
        }
        console.log(ui.yellow(`未知命令 ${command}；/help 查看可用命令`))
        continue
      }
      try {
        const executed = await executeTurn(runtime, line, options)
        printTurnFooter(executed)
      } catch (error) {
        printError(error)
      }
    }
    return 0
  } finally {
    process.removeListener('SIGINT', onSigint)
    rl.close()
    await runtime.close()
    await context.app.close()
  }
}

function argsPreview(args: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(args)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    parts.push(`${key}=${text.length > 60 ? `${text.slice(0, 60)}…` : text}`)
  }
  return parts.join(' ').replace(/\s+/g, ' ').slice(0, 160)
}
