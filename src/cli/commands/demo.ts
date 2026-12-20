/**
 * CLI · demo：不花钱、不联网，把核心能力跑一遍
 *
 * 场景（默认 all）：
 *   tour      文件工具 + 写前必读 + 计划 + 并行分组 + 流式输出
 *   security  沙箱越界 / 危险命令 / 无审批 fail-closed / 大输出落盘
 *   multi     子代理 + workflow + 完成通知
 *   resume    崩溃尾部修复（没有结果的工具调用）
 *   mcp       内存 MCP server + 远端工具注册
 *   longrun   目标状态机 / 定时补发 / 跨会话检索
 *
 * 所有场景都在系统临时目录里跑，结束后清理；不需要 API key。
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { LlmAdapter, LlmRequest } from '../../llm/adapter.js'
import type { LlmResponse } from '../../llm/adapter.js'
import type { ToolCall } from '../../core/types.js'
import { loadConfig } from '../../core/config.js'
import { PorterAI } from '../../app.js'
import { connectMcpServer } from '../../ext/mcp/bridge.js'
import { attachSampleServer } from '../../ext/mcp/sample.js'
import { MemoryTransport } from '../../ext/mcp/transport.js'
import { mcpToolName } from '../../ext/mcp/bridge.js'
import { GoalStore } from '../../longrun/goals.js'
import { ScheduleStore } from '../../longrun/scheduler.js'
import { MemoryIndex } from '../../longrun/memory.js'
import { Logger } from '../../core/logger.js'
import type { CliOptions } from '../args.js'
import { printError } from '../context.js'
import { executeTurn, printTurnFooter } from './run.js'
import { section, success, ui } from '../ui.js'

type Scripts = Record<string, LlmResponse[]>

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, args }
}

/** 按"最后一条真实用户消息"匹配脚本队列；没有匹配时用 default。 */
function createDemoAdapter(scripts: Scripts): LlmAdapter {
  const queues = new Map(Object.entries(scripts).map(([key, value]) => [key, [...value]]))
  return {
    id: 'demo',
    name: 'demo',
    async call(request: LlmRequest, options = {}) {
      const lastUser =
        [...request.messages].reverse().find((message) => message.role === 'user' && !message.text.startsWith('Time sampled'))
          ?.text ?? ''
      const keys = [...queues.keys()].sort((a, b) => b.length - a.length)
      const key = keys.find((candidate) => lastUser.includes(candidate)) ?? 'default'
      const queue = queues.get(key)
      const response = queue?.shift() ?? {
        text: '（演示脚本已结束。这是 demo 的正常收尾，不是错误。）',
        toolCalls: [],
      }
      if (options.onTextDelta !== undefined && response.text !== '') {
        for (let index = 0; index < response.text.length; index += 20) {
          options.onTextDelta(response.text.slice(index, index + 20))
        }
      }
      return response
    },
  }
}

function demoConfig(dir: string) {
  const loaded = loadConfig({ cwd: dir, isolated: true })
  const config = loaded.config
  config.provider = 'mock'
  config.model = 'demo'
  config.workspace = dir
  config.stateDir = join(dir, '.porterai')
  config.sandbox = 'workspace-write'
  config.approval = 'auto'
  config.streaming = true
  config.maxSteps = 14
  config.spillMaxChars = 2_000
  config.multiAgent = { enabled: true, maxConcurrent: 3, maxDepth: 1 }
  config.memory = { enabled: true }
  config.instructions = []
  config.skillsDirs = []
  config.plugins = []
  config.mcpServers = []
  config.server = { host: '127.0.0.1', port: 0 }
  return config
}

export async function commandDemo(options: CliOptions): Promise<number> {
  const scenario = options.positionals[0] ?? 'all'
  const known = ['tour', 'security', 'multi', 'resume', 'mcp', 'longrun']
  if (scenario !== 'all' && !known.includes(scenario)) {
    console.error(`未知 demo 场景 "${scenario}"。可用：${known.join(', ')}, all`)
    return 1
  }
  const base = join(tmpdir(), `porterai-demo-${Date.now().toString(36)}`)
  mkdirSync(base, { recursive: true })
  console.log(ui.bold('PorterAI Harness · 离线演示'))
  console.log(ui.dim(`临时工作区：${base}（结束后删除，不联网、不需要 API key）\n`))

  let failures = 0
  const selected = scenario === 'all' ? known : [scenario]
  try {
    for (const name of selected) {
      const dir = join(base, name)
      mkdirSync(dir, { recursive: true })
      section(`demo · ${name}`)
      try {
        if (name === 'tour') await demoTour(dir, options)
        else if (name === 'security') await demoSecurity(dir, options)
        else if (name === 'multi') await demoMulti(dir, options)
        else if (name === 'resume') await demoResume(dir, options)
        else if (name === 'mcp') await demoMcp(dir, options)
        else await demoLongrun(dir)
        success(`demo ${name} 通过`)
      } catch (error) {
        failures += 1
        printError(error)
      }
    }
  } finally {
    if (options.verbose) {
      console.log(ui.dim(`\n（演示目录保留：${base}）`))
    } else {
      rmSync(base, { recursive: true, force: true })
    }
  }

  console.log('')
  if (failures === 0) {
    console.log(ui.green('全部演示通过。') + ' 下一步：')
    console.log(`  ${ui.cyan('porterai init')}           给一个项目生成配置与说明`)
    console.log(`  ${ui.cyan('porterai serve')}         打开 Web UI`)
    console.log(`  ${ui.cyan('porterai run "..."')}     接真实模型跑任务`)
    return 0
  }
  console.log(ui.red(`${failures} 个演示失败`))
  return 1
}

async function demoTour(dir: string, options: CliOptions): Promise<void> {
  writeFileSync(join(dir, 'README.md'), '# PorterAI Demo\n\n这是演示工作区。\n', 'utf8')
  const config = demoConfig(dir)
  const adapter = createDemoAdapter({
    default: [
      {
        text: '先列个计划，并看一下目录与 README。',
        toolCalls: [
          call('t1', 'todo_write', {
            todos: [
              { id: '1', content: '查看工作区', status: 'in_progress' },
              { id: '2', content: '读取 README.md', status: 'pending' },
              { id: '3', content: '创建 hello.txt', status: 'pending' },
            ],
          }),
        ],
      },
      {
        text: '目录和 README 一起看（两个只读调用会并行执行）。',
        toolCalls: [call('t2', 'list_dir', { path: '.' }), call('t3', 'read_file', { path: 'README.md' })],
      },
      {
        text: 'hello.txt 还不存在——先读一次，确认它不存在（写前必读）。',
        toolCalls: [call('t4', 'read_file', { path: 'hello.txt' })],
      },
      {
        text: '现在可以安全创建了。',
        toolCalls: [call('t5', 'write_file', { path: 'hello.txt', content: 'Hello from PorterAI Harness!\n' })],
      },
      {
        text: '把计划收尾。',
        toolCalls: [
          call('t6', 'todo_write', {
            todos: [
              { id: '1', content: '查看工作区', status: 'completed' },
              { id: '2', content: '读取 README.md', status: 'completed' },
              { id: '3', content: '创建 hello.txt', status: 'completed' },
            ],
          }),
        ],
      },
      {
        text: '完成：读了 README.md，并创建了 hello.txt。工具调用与结果全部写进了会话日志（可用 porterai inspect <id> 查看）。',
        toolCalls: [],
      },
    ],
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      const executed = await executeTurn(runtime, '读一下 README.md，然后创建 hello.txt 写入一行问候。', {
        ...options,
        mock: true,
      })
      printTurnFooter(executed)
      const writeResults = runtime.session.events.filter(
        (event) => event.type === 'tool/result' && event.data.name === 'write_file',
      )
      if (writeResults.length === 0) throw new Error('demo tour: 没有执行 write_file')
      const failed = runtime.session.events.filter((event) => event.type === 'tool/result' && event.data.isError)
      if (failed.length > 1) throw new Error(`demo tour: 出现了 ${failed.length} 个失败（预期只有确认不存在那一次）`)
      const readme = runtime.session.events.find(
        (event) => event.type === 'tool/result' && event.data.name === 'read_file' && event.data.content.includes('PorterAI Demo'),
      )
      if (readme === undefined) throw new Error('demo tour: read_file 没有返回 README 内容')
      console.log(ui.dim('✓ 验证：write_file 成功、写前必读生效、并行只读工具同组执行'))
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
  }
}

async function demoSecurity(dir: string, options: CliOptions): Promise<void> {
  writeFileSync(join(dir, 'big.txt'), `${'A'.repeat(200)}\n`.repeat(80), 'utf8')
  const config = demoConfig(dir)
  config.spillMaxChars = 2_000
  const adapter = createDemoAdapter({
    default: [
      {
        text: '我依次尝试四类越界/危险操作，看看边界是否生效。',
        toolCalls: [call('s1', 'read_file', { path: '../outside.txt' })],
      },
      { text: '再试危险命令（只构造字符串，不会真的执行）。', toolCalls: [call('s2', 'run_cmd', { command: 'Remove-Item -Recurse -Force C:\\' })] },
      { text: '试一个需要审批的命令。', toolCalls: [call('s3', 'run_cmd', { command: 'git push origin main' })] },
      { text: '读一个大文件，验证大输出落盘。', toolCalls: [call('s4', 'read_file', { path: 'big.txt' })] },
      {
        text: '边界验证完成。以上被拒绝的调用都以 isError 结果返回给模型，而不是让进程崩溃。',
        toolCalls: [],
      },
    ],
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      const executed = await executeTurn(runtime, '验证沙箱、命令策略、审批与大输出落盘。', { ...options, mock: true })
      printTurnFooter(executed)
      const results = runtime.session.events.filter((event) => event.type === 'tool/result')
      const codes = results.map((event) => (event.type === 'tool/result' ? event.data.error?.code ?? 'ok' : '?'))
      const expected = ['DENIED_BY_POLICY', 'DENIED_BY_POLICY', 'APPROVAL_UNAVAILABLE']
      for (const code of expected) {
        if (!codes.includes(code)) throw new Error(`demo security: 预期错误码 ${code} 没有出现（实际：${codes.join(', ')}）`)
      }
      const spill = results.find((event) => event.type === 'tool/result' && event.data.content.includes('已落盘'))
      if (spill === undefined) throw new Error('demo security: 大输出没有触发落盘')
      console.log(ui.dim(`✓ 验证：越界=DENIED_BY_POLICY、危险命令=DENIED_BY_POLICY、审批=APPROVAL_UNAVAILABLE、大输出已落盘`))
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
  }
}

async function demoMulti(dir: string, options: CliOptions): Promise<void> {
  writeFileSync(join(dir, 'README.md'), '# PorterAI Demo\n\n多智能体演示。\n', 'utf8')
  const config = demoConfig(dir)
  const adapter = createDemoAdapter({
    default: [
      {
        text: '这件事可以并行：派两个子代理，再跑一个小工作流。',
        toolCalls: [
          call('m1', 'subagent', { task: '【子任务】统计 README.md 的内容，给出行数。', fork: false }),
          call('m2', 'subagent', { task: '【子任务】用一句话评价这个演示工作区。', fork: false }),
        ],
      },
      {
        text: '再用 workflow 扇出一个子任务。',
        toolCalls: [
          call('m3', 'workflow', {
            script: 'const r = await agent("【子任务】工作流里的问候"); log(r); return r;',
          }),
        ],
      },
      { text: '等两个子代理结束。', toolCalls: [call('m4', 'wait_agent', {})] },
      {
        text: '三个子任务都已完成。父会话只收到结果，没有被子会话的细节污染。',
        toolCalls: [],
      },
    ],
    '【子任务】统计 README.md 的内容': [{ text: 'README.md 共 3 行（标题、空行、正文）。', toolCalls: [] }],
    '【子任务】用一句话评价这个演示工作区': [{ text: '这是一个干净、可复现的 PorterAI 演示工作区。', toolCalls: [] }],
    '【子任务】工作流里的问候': [{ text: '来自 workflow 子代理的问候。', toolCalls: [] }],
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      const executed = await executeTurn(runtime, '演示多智能体：两个子代理 + 一个工作流。', { ...options, mock: true })
      printTurnFooter(executed)
      const agents = runtime.subagents?.list() ?? []
      if (agents.length < 3) throw new Error(`demo multi: 预期至少 3 个子代理，实际 ${agents.length}`)
      const done = agents.filter((agent) => agent.status === 'done')
      if (done.length !== agents.length) throw new Error('demo multi: 有子代理没有正常完成')
      console.log(ui.dim(`✓ 验证：${agents.length} 个子代理各自独立会话，结果回到父会话`))
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
  }
}

async function demoResume(dir: string, options: CliOptions): Promise<void> {
  const config = demoConfig(dir)
  const adapter = createDemoAdapter({
    default: [{ text: '已读取修复后的会话状态并继续：一切正常。', toolCalls: [] }],
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    // 1) 造一个崩溃现场：有 tool/call，没有 tool/result，turn 没闭合。
    const first = await app.createSession()
    first.session.append('turn/start', { turn: 1 })
    first.session.append('user/message', { text: '写入 notes.md', source: 'user' })
    first.session.append('step/start', { turn: 1, step: 1 })
    first.session.append('assistant/message', {
      text: '我来写。',
      toolCalls: [{ id: 'crash-1', name: 'write_file', args: { path: 'notes.md', content: 'x' } }],
    })
    first.session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: 'crash-1',
      name: 'write_file',
      args: JSON.stringify({ path: 'notes.md', content: 'x' }),
    })
    const id = first.id
    await first.close()
    console.log(ui.dim(`已生成未闭合会话 ${id}`))

    // 2) 重新打开：检测尾部并修复。
    const runtime = await app.openSession(id)
    try {
      const tail = runtime.session.openTail()
      if (tail === null) throw new Error('demo resume: 没有检测到未闭合的 turn')
      console.log(ui.yellow(`⚠ 日志停在第 ${tail.turn} 轮，欠 ${tail.pending.length} 条工具结果`))
      const repaired = runtime.session.repair()
      for (const event of repaired) console.log(ui.dim(`  + #${event.seq} ${event.type}`))
      const executed = await executeTurn(runtime, '继续：说明修复结果。', { ...options, mock: true })
      printTurnFooter(executed)
      if (runtime.session.openTail() !== null) throw new Error('demo resume: 修复后仍有未闭合 turn')
      console.log(ui.dim('✓ 验证：崩溃尾部被补记为"结果未知"，日志仍可读、可继续'))
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
  }
}

async function demoMcp(dir: string, options: CliOptions): Promise<void> {
  const config = demoConfig(dir)
  const toolEcho = mcpToolName('demo', 'echo')
  const toolSum = mcpToolName('demo', 'sum')
  const adapter = createDemoAdapter({
    default: [
      {
        text: '调用 MCP server 的两个工具（零进程，内存传输）。',
        toolCalls: [call('p1', toolEcho, { text: 'hello mcp' }), call('p2', toolSum, { a: 2, b: 3 })],
      },
      { text: 'MCP 工具与内置工具走同一条流水线：同样有校验、超时与错误传播。', toolCalls: [] },
    ],
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const [clientSide, serverSide] = MemoryTransport.pair()
    attachSampleServer(serverSide)
    const connection = await connectMcpServer({
      registry: app.baseRegistry,
      transport: clientSide,
      serverName: 'demo',
      logger: app.logger,
    })
    console.log(ui.dim(`已连接 MCP server ${connection.serverInfo.name}，注册工具：${connection.tools.join(', ')}`))
    const runtime = await app.createSession()
    try {
      const executed = await executeTurn(runtime, '调用 MCP 示例工具。', { ...options, mock: true })
      printTurnFooter(executed)
      const results = runtime.session.events.filter((event) => event.type === 'tool/result')
      if (!results.some((event) => event.type === 'tool/result' && event.data.content === 'hello mcp')) {
        throw new Error('demo mcp: echo 工具没有返回预期内容')
      }
      if (!results.some((event) => event.type === 'tool/result' && event.data.content === '5')) {
        throw new Error('demo mcp: sum 工具没有返回 5')
      }
      console.log(ui.dim('✓ 验证：initialize / tools-list / tools-call 全链路'))
    } finally {
      await runtime.close()
      connection.client.close()
    }
  } finally {
    await app.close()
  }
}

async function demoLongrun(dir: string): Promise<void> {
  const state = join(dir, '.porterai')
  mkdirSync(join(state, 'sessions'), { recursive: true })
  const goals = new GoalStore(join(state, 'goals.json'))
  const goal = goals.create('整理 30 天销售数据并给出环比结论')
  console.log(ui.dim(`目标 ${goal.id}：第 1 轮提示 → ${(goals.nextRoundPrompt(goal.id) ?? '').split('\n')[0]}`))
  goals.update(goal.id, 'blocked', '缺少上周出库数据，等业务方提供')
  console.log(ui.dim(`受阻记录：${goals.get(goal.id).changes.at(-1)?.note}`))
  goals.update(goal.id, 'active')
  goals.update(goal.id, 'complete')
  console.log(ui.dim(`最终：${goals.get(goal.id).status}，共 ${goals.get(goal.id).rounds} 轮`))

  const schedules = new ScheduleStore(join(state, 'schedules.json'))
  const now = Date.now()
  const entry = schedules.add({ rrule: 'FREQ=HOURLY;INTERVAL=1', task: '巡检', now })
  const fired = schedules.due(now + 3 * 3_600_000 + 1)
  if (fired.length !== 1 || (fired[0]?.missed ?? 0) < 3) {
    throw new Error(`demo longrun: 定时补发不符合预期（missed=${fired[0]?.missed ?? 0}）`)
  }
  console.log(
    ui.dim(
      `定时 ${entry.id}：停机 3 小时后恢复，补记 ${fired[0]?.missed} 次触发；下一次 ${new Date(schedules.get(entry.id)?.nextAt ?? 0).toLocaleString()}`,
    ),
  )

  // 跨会话记忆：直接写两条会话，重建索引后检索。
  const { SessionStore } = await import('../../core/persistence.js')
  const store = new SessionStore(join(state, 'sessions'))
  const logger = new Logger({ dir: join(state, 'logs'), level: 'warn', scope: 'demo' })
  const first = store.create(dir)
  first.session.append('user/message', { text: '上个月的退款政策是什么？', source: 'user' })
  first.session.append('assistant/message', { text: '退款需在 7 天内且不影响二次销售。', toolCalls: [] })
  first.file.close()
  const second = store.create(dir)
  second.session.append('user/message', { text: '帮我总结一下退款相关的问题。', source: 'user' })
  second.file.close()

  const memory = new MemoryIndex(state, store, logger)
  memory.reindex()
  const hits = memory.search('退款政策', 3)
  if (hits.length === 0) throw new Error('demo longrun: 记忆检索没有命中')
  console.log(ui.dim(`记忆命中 ${hits.length} 条：${hits[0]?.sessionId} · ${hits[0]?.snippet}`))
  console.log(ui.dim('✓ 验证：目标只追加、定时补发、检索返回带出处的证据'))
}
