/**
 * CLI · 长时能力：goal / schedule / memory / daemon
 *
 * 目标：跨轮续跑，完成/受阻显式记录。
 * 定时：RRULE 子集 + 补发（停机恢复不丢触发）。
 * 记忆：跨会话检索证据（带 sessionId）。
 * daemon：把定时与目标接成后台循环（单实例锁）。
 */

import { join } from 'node:path'
import type { CliOptions } from '../args.js'
import { createApp, printError } from '../context.js'
import { printTurnFooter, executeTurn } from './run.js'
import { section, ui } from '../ui.js'
import { GoalStore, type Goal, type GoalStatus } from '../../longrun/goals.js'
import { ScheduleStore, describeRule, parseRrule } from '../../longrun/scheduler.js'
import { Daemon } from '../../longrun/daemon.js'
import type { GoalHandle } from '../../tools/types.js'

const STATUSES: readonly GoalStatus[] = ['active', 'paused', 'blocked', 'complete']

function goalsPath(stateDir: string): string {
  return join(stateDir, 'goals.json')
}

function schedulesPath(stateDir: string): string {
  return join(stateDir, 'schedules.json')
}

function printGoal(goal: Goal): void {
  console.log(`${ui.cyan(goal.id)} ${ui.bold(goal.status)} · ${goal.rounds} 轮 · ${goal.objective}`)
  console.log(ui.dim(`  created ${new Date(goal.createdAt).toISOString()}${goal.sessionId === undefined ? '' : ` · session ${goal.sessionId}`}`))
  for (const change of goal.changes) {
    console.log(
      ui.dim(`  · round ${String(change.round).padStart(2)}  ${change.status}  ${new Date(change.at).toISOString()}${change.note === undefined ? '' : ` — ${change.note}`}`),
    )
  }
}

export async function commandGoal(options: CliOptions): Promise<number> {
  const context = await createApp({ ...options, json: options.json })
  const store = new GoalStore(goalsPath(context.config.stateDir))
  const action = options.positionals[0] ?? 'list'
  try {
    if (action === 'create') {
      const objective = options.positionals.slice(1).join(' ').trim()
      if (objective === '') throw new Error('用法: porterai goal create <目标>')
      const goal = store.create(objective)
      console.log(`${ui.green('✓')} 已创建目标 ${ui.cyan(goal.id)}`)
      console.log(ui.dim(`  下一步：porterai goal run ${goal.id}`))
      return 0
    }
    if (action === 'list') {
      const goals = store.list()
      if (goals.length === 0) {
        console.log('还没有目标。创建：porterai goal create "整理项目文档并给出改进建议"')
        return 0
      }
      for (const goal of goals) {
        console.log(
          `${ui.cyan(goal.id)} ${ui.bold(goal.status.padEnd(8))} ${String(goal.rounds).padStart(2)} 轮  ${goal.objective.slice(0, 60)}`,
        )
      }
      return 0
    }
    if (action === 'show') {
      const id = options.positionals[1]
      if (id === undefined) throw new Error('用法: porterai goal show <id>')
      printGoal(store.get(id))
      return 0
    }
    if (action === 'update') {
      const [id, status, ...note] = options.positionals.slice(1)
      if (id === undefined || status === undefined || !STATUSES.includes(status as GoalStatus)) {
        throw new Error('用法: porterai goal update <id> <active|paused|blocked|complete> [说明]')
      }
      const goal = store.update(id, status as GoalStatus, note.join(' ').trim() || undefined)
      console.log(`${ui.green('✓')} ${goal.id} → ${goal.status}`)
      return 0
    }
    if (action === 'run') {
      const id = options.positionals[1]
      if (id === undefined) throw new Error('用法: porterai goal run <id> [--rounds=3]')
      let goal = store.get(id)
      if (goal.status !== 'active') {
        console.log(ui.yellow(`目标 ${id} 当前是 ${goal.status}，只有 active 才会续跑。`))
        return 0
      }
      const maxRounds = Math.min(20, Math.max(1, options.rounds ?? 3))
      const runtime =
        goal.sessionId !== undefined && context.app.store.exists(goal.sessionId)
          ? await context.app.openSession(goal.sessionId)
          : await context.app.createSession()
      if (goal.sessionId === undefined) {
        goal = store.attachSession(goal.id, runtime.id)
      }
      console.log(ui.bold(`目标 ${goal.id}`) + ui.dim(` · 会话 ${runtime.id} · 最多 ${maxRounds} 轮`))
      try {
        for (let round = 1; round <= maxRounds; round += 1) {
          goal = store.get(id)
          if (goal.status !== 'active') break
          const prompt = store.nextRoundPrompt(id)
          if (prompt === null) break
          const handle: GoalHandle = {
            id: goal.id,
            objective: goal.objective,
            status: goal.status,
            update: (status, note) => {
              store.update(goal.id, status, note)
            },
          }
          runtime.setGoal(handle)
          console.log(ui.dim(`\n── round ${goal.rounds} ──`))
          const executed = await executeTurn(runtime, prompt, { ...options, verbose: false })
          printTurnFooter(executed)
          if (executed.result.ended.kind === 'error') break
        }
      } finally {
        runtime.setGoal(undefined)
        await runtime.close()
      }
      printGoal(store.get(id))
      return 0
    }
    console.log('用法: porterai goal <create|list|show|update|run> ...')
    return 1
  } catch (error) {
    printError(error)
    return 1
  } finally {
    await context.app.close()
  }
}

export async function commandSchedule(options: CliOptions): Promise<number> {
  const context = await createApp({ ...options, json: options.json })
  const store = new ScheduleStore(schedulesPath(context.config.stateDir))
  const action = options.positionals[0] ?? 'list'
  try {
    if (action === 'add') {
      const rrule = options.positionals[1]
      const task = options.positionals.slice(2).join(' ').trim()
      if (rrule === undefined || task === '') {
        throw new Error('用法: porterai schedule add "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" "任务内容" [--session=<id>]')
      }
      if (options.session !== undefined && !context.app.store.exists(options.session)) {
        throw new Error(`--session 指定的会话不存在：${options.session}`)
      }
      const entry = store.add({
        rrule,
        task,
        ...(options.session === undefined ? {} : { target: { kind: 'session', sessionId: options.session } }),
      })
      console.log(`${ui.green('✓')} 已添加 ${ui.cyan(entry.id)}：${describeRule(entry.parsed)}`)
      console.log(ui.dim(`  下次触发：${new Date(entry.nextAt).toLocaleString()}（${entry.target.kind === 'new' ? '每次新建会话' : `会话 ${entry.target.sessionId}`}）`))
      return 0
    }
    if (action === 'list') {
      const entries = store.list()
      if (entries.length === 0) {
        console.log('还没有定时任务。示例：porterai schedule add "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" "生成昨日进展摘要"')
        return 0
      }
      for (const entry of entries) {
        console.log(
          `${ui.cyan(entry.id)} ${entry.enabled ? ui.green('on ') : ui.dim('off')} 下次 ${new Date(entry.nextAt).toLocaleString()}  ${describeRule(entry.parsed)}  →  ${entry.task.slice(0, 50)}`,
        )
      }
      console.log(ui.dim('\n用 porterai daemon 启动调度循环。'))
      return 0
    }
    if (action === 'remove') {
      const id = options.positionals[1]
      if (id === undefined) throw new Error('用法: porterai schedule remove <id>')
      console.log(store.remove(id) ? `${ui.green('✓')} 已删除 ${id}` : ui.yellow(`找不到 ${id}`))
      return 0
    }
    if (action === 'enable' || action === 'disable') {
      const id = options.positionals[1]
      if (id === undefined) throw new Error(`用法: porterai schedule ${action} <id>`)
      const entry = store.setEnabled(id, action === 'enable')
      console.log(`${ui.green('✓')} ${entry.id} → ${entry.enabled ? 'enabled' : 'disabled'}`)
      return 0
    }
    console.log('用法: porterai schedule <add|list|remove|enable|disable> ...')
    return 1
  } catch (error) {
    printError(error)
    return 1
  } finally {
    await context.app.close()
  }
}

export async function commandMemory(options: CliOptions): Promise<number> {
  const context = await createApp({ ...options, json: options.json })
  try {
    if (context.app.memory === undefined) {
      console.error('记忆功能未开启（config.memory.enabled=false）')
      return 1
    }
    const action = options.positionals[0] ?? 'stats'
    if (action === 'search') {
      const query = options.positionals.slice(1).join(' ').trim()
      if (query === '') throw new Error('用法: porterai memory search <关键词>')
      const hits = context.app.memory.search(query, 8)
      if (hits.length === 0) {
        console.log(`没有找到与 ${JSON.stringify(query)} 相关的历史片段。`)
        return 0
      }
      for (const hit of hits) {
        console.log(`${ui.cyan(hit.sessionId)} ${ui.dim(hit.role)} ${hit.snippet}`)
      }
      return 0
    }
    if (action === 'reindex') {
      const result = context.app.memory.reindex()
      console.log(`${ui.green('✓')} 已重建索引：${result.docs} 个片段 / ${result.sessions} 个会话`)
      return 0
    }
    const stats = context.app.memory.stats()
    console.log(`记忆片段 ${stats.docs} · 词条 ${stats.terms} · 构建于 ${stats.builtAt === 0 ? '未构建' : new Date(stats.builtAt).toISOString()}`)
    if (stats.builtAt === 0) console.log(ui.dim('运行 porterai memory reindex 构建索引'))
    return 0
  } catch (error) {
    printError(error)
    return 1
  } finally {
    await context.app.close()
  }
}

export async function commandDaemon(options: CliOptions): Promise<number> {
  const context = await createApp({ ...options, json: options.json })
  const goals = new GoalStore(goalsPath(context.config.stateDir))
  const schedules = new ScheduleStore(schedulesPath(context.config.stateDir))
  const app = context.app

  const daemon = new Daemon({
    stateDir: context.config.stateDir,
    schedules,
    goals,
    runGoals: options.goals,
    ...(options.tickMs === undefined ? {} : { tickMs: options.tickMs }),
    logger: app.logger,
    runner: {
      runSchedule: async (entry, missed) => {
        console.log(
          `${ui.cyan('[schedule]')} ${entry.id} 触发${missed > 1 ? ui.yellow(`（补发 ${missed} 次中的一次）`) : ''}：${entry.task.slice(0, 60)}`,
        )
        const runtime =
          entry.target.kind === 'session' && app.store.exists(entry.target.sessionId)
            ? await app.openSession(entry.target.sessionId)
            : await app.createSession()
        try {
          const result = await runtime.run(entry.task)
          console.log(ui.dim(`  → ${result.ended.kind} · ${result.steps} 步 · ${result.answer.slice(0, 80)}`))
        } finally {
          await runtime.close()
        }
      },
      runGoal: async (goal) => {
        console.log(`${ui.cyan('[goal]')} ${goal.id} 第 ${goal.rounds + 1} 轮：${goal.objective.slice(0, 60)}`)
        const runtime =
          goal.sessionId !== undefined && app.store.exists(goal.sessionId)
            ? await app.openSession(goal.sessionId)
            : await app.createSession()
        try {
          if (goal.sessionId === undefined) goals.attachSession(goal.id, runtime.id)
          const prompt = goals.nextRoundPrompt(goal.id)
          if (prompt === null) return { status: goal.status }
          runtime.setGoal({
            id: goal.id,
            objective: goal.objective,
            status: goal.status,
            update: (status, note) => {
              goals.update(goal.id, status, note)
            },
          })
          await runtime.run(prompt)
          return { status: goals.get(goal.id).status }
        } finally {
          runtime.setGoal(undefined)
          await runtime.close()
        }
      },
    },
  })

  try {
    daemon.start()
    console.log(ui.bold('PorterAI daemon 已启动'))
    console.log(ui.dim(`  workspace ${context.config.workspace}`))
    console.log(ui.dim(`  定时任务 ${schedules.list().length} 个${options.goals ? ` · 目标续跑开启（${goals.list().filter((goal) => goal.status === 'active').length} 个 active）` : ''}`))
    console.log(ui.dim(`  每 ${options.tickMs ?? 30_000}ms 扫描一次；Ctrl+C 停止`))
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve)
      process.once('SIGTERM', resolve)
    })
    return 0
  } catch (error) {
    printError(error)
    return 1
  } finally {
    await daemon.stop()
    await app.close()
  }
}

export { parseRrule }
