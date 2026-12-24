/**
 * CLI · 诊断类命令：sessions / replay / inspect / project / prompt / capabilities / config
 *
 * 这些命令只读会话文件，不需要模型 key——出问题时它们是第一现场。
 */

import { maskSecret } from '../../core/config.js'
import { describeEvent } from '../../core/events.js'
import { project } from '../../core/projection.js'
import { VERSION } from '../../core/version.js'
import { describeProviders, resolveBaseUrl } from '../../llm/registry.js'
import { describeSandbox } from '../../security/sandbox.js'
import { loadConfig } from '../../core/config.js'
import type { CliOptions } from '../args.js'
import { buildConfigFlags, createApp, printError } from '../context.js'
import { firstLine, formatCacheHit, formatCount, formatDuration, formatTime, section, truncate, ui } from '../ui.js'

export async function commandSessions(options: CliOptions): Promise<number> {
  try {
    const context = await createApp(options)
    const sessions = context.app.listSessions({ includeSubagents: options.verbose })
    if (sessions.length === 0) {
      console.log(`还没有会话（${context.config.stateDir}\\sessions）`)
      return 0
    }
    console.log(ui.dim(`${sessions.length} 个会话（最近在前）`))
    for (const summary of sessions) {
      const status =
        summary.lastStatus === 'running'
          ? ui.yellow('running')
          : summary.lastStatus === 'ended'
            ? ui.green('ended')
            : ui.dim('idle')
      console.log(
        `${ui.cyan(summary.id)}  ${ui.dim(formatTime(summary.createdAt))}  ${status}  ${String(summary.turns).padStart(2)} turns  ${truncate(summary.title, 48)}${summary.tornTail ? ui.red('  [尾部损坏]') : ''}`,
      )
    }
    return 0
  } catch (error) {
    printError(error)
    return 1
  }
}

export async function commandReplay(options: CliOptions, id: string): Promise<number> {
  try {
    const context = await createApp(options)
    const { session, loaded } = context.app.store.read(id)
    const messages = session.deriveMessages()
    console.log(ui.bold(`会话 ${id}`) + ui.dim(` · ${loaded.events.length} 条事件 → ${messages.length} 条消息${loaded.tornTail ? ' · 尾部残缺已忽略' : ''}`))
    messages.forEach((message, index) => {
      const role = message.role.padEnd(9)
      const calls = message.toolCalls?.length === undefined ? '' : `  [+${message.toolCalls.length} tool call]`
      const error = message.isError === true ? ' [error]' : ''
      console.log(`${ui.dim(String(index).padStart(3))} ${role} ${truncate(message.text, 160)}${calls}${error}`)
    })
    return 0
  } catch (error) {
    printError(error)
    return 1
  }
}

export async function commandInspect(options: CliOptions, id: string): Promise<number> {
  try {
    const context = await createApp(options)
    const { session, loaded } = context.app.store.read(id)
    const nodes = new Set(session.surfaceNodes())
    const shadowed = new Set<number>()
    for (const event of loaded.events) {
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') {
        for (const seq of event.sourceEventSeqs ?? []) shadowed.add(seq)
      }
    }
    console.log(ui.bold(`会话 ${id}`) + ui.dim(`  ${new Date(loaded.header.createdAt).toISOString()}`))
    console.log(ui.dim(`cwd ${loaded.header.cwd}`))
    for (const event of loaded.events) {
      const mark = shadowed.has(event.seq)
        ? ui.yellow('  ← 已遮蔽')
        : nodes.has(event.seq)
          ? ui.green('  ·surface')
          : ''
      console.log(`${String(event.seq).padStart(4)}  ${event.type.padEnd(18)} ${describeEvent(event)}${mark}`)
    }
    const stats = session.stats()
    section('统计')
    console.log(
      `${stats.events} 事件 / ${stats.turns} 轮 / ${stats.steps} 步 / ${stats.toolCalls} 次调用（${stats.toolErrors} 失败）`,
    )
    console.log(`上下文：${stats.nodes} 节点 / ${stats.messages} 消息 / ${stats.compactions} 次压缩 / 遮蔽 ${stats.shadowed}`)
    const cache = formatCacheHit(stats.usage)
    console.log(
      `用量：${stats.usage.estimated === true ? '≈' : ''}${formatCount(stats.usage.input)} 输入 / ${formatCount(stats.usage.output)} 输出 token${cache === '' ? '' : ` · ${cache}`}`,
    )
    return 0
  } catch (error) {
    printError(error)
    return 1
  }
}

export async function commandProject(options: CliOptions, id: string): Promise<number> {
  try {
    const context = await createApp(options)
    const { session, loaded } = context.app.store.read(id)
    const view = project(session, { createdAt: loaded.header.createdAt, cwd: loaded.header.cwd, model: context.config.model })
    console.log(ui.bold(`会话 ${id}`) + ui.dim(` · ${view.status.state}${view.status.turn === null ? '' : ` turn ${view.status.turn}`}`))
    console.log(ui.dim(`节点 ${view.counts.nodes} / 消息 ${view.counts.messages} / 压缩 ${view.counts.compactions}`))
    for (const item of view.items) {
      if (item.kind === 'message') {
        console.log(`[${item.role}] ${truncate(item.text, 160)}`)
      } else if (item.kind === 'tool') {
        console.log(`[tool:${item.name}${item.isError ? '!' : ''}] ${truncate(item.result, 120)}`)
      } else if (item.kind === 'notice') {
        console.log(ui.dim(`[${item.source}] ${truncate(item.text, 120)}`))
      } else if (item.kind === 'changes') {
        console.log(ui.dim(`[changes] ${item.files.length}/${item.total} 个文件：${item.files.slice(0, 5).map((file) => file.path).join(', ')}`))
      } else {
        console.log(ui.yellow(`[✂ 压缩] 遮蔽 ${item.shadowed} 个节点 · ${truncate(item.summary, 100)}`))
      }
    }
    return 0
  } catch (error) {
    printError(error)
    return 1
  }
}

export async function commandPrompt(options: CliOptions): Promise<number> {
  try {
    const context = await createApp(options)
    const assembly = await context.app.assemblePrompt()
    console.log(`分段（按 order 升序）：`)
    for (const part of assembly.sections) {
      console.log(`  ${String(part.order).padStart(3)}  ${part.name.padEnd(14)} ${String(part.chars).padStart(6)} 字符`)
    }
    console.log(ui.dim(`\n合计 ${assembly.text.length} 字符\n${'─'.repeat(64)}`))
    console.log(assembly.text)
    console.log(ui.dim('─'.repeat(64)))
    return 0
  } catch (error) {
    printError(error)
    return 1
  }
}

export async function commandCapabilities(options: CliOptions): Promise<number> {
  try {
    const context = await createApp(options)
    const caps = context.app.capabilities()
    console.log(ui.bold(`PorterAI Harness v${caps.version}`))
    console.log(ui.dim(`${caps.provider}:${caps.model} @ ${caps.baseUrl}`))
    console.log(ui.dim(`workspace ${caps.workspace}`))
    console.log(ui.dim(`sandbox ${caps.sandbox} · 审批 ${caps.approval}`))

    section(`工具（${caps.tools.length}）`)
    const groups = new Map<string, typeof caps.tools>()
    for (const tool of caps.tools) {
      const list = groups.get(tool.category ?? 'other') ?? []
      list.push(tool)
      groups.set(tool.category ?? 'other', list)
    }
    for (const [category, tools] of [...groups.entries()].sort()) {
      console.log(ui.dim(`\n# ${category}`))
      for (const tool of tools) {
        console.log(`  ${tool.name.padEnd(22)} ${ui.dim(`${tool.source}${tool.origin === undefined ? '' : `·${tool.origin}`}`)}`)
        console.log(`  ${' '.repeat(22)} ${ui.dim(firstLine(tool.description, 110))}`)
      }
    }

    section(`技能（${caps.skills.length}）`)
    if (caps.skills.length === 0) console.log(ui.dim('（无；把 SKILL.md 放进 skills/<name>/ 即可）'))
    for (const skill of caps.skills) console.log(`${skill.name.padEnd(22)} ${ui.dim(firstLine(skill.description, 100))}`)

    section(`插件（${caps.plugins.length}）`)
    if (caps.plugins.length === 0) console.log(ui.dim('（无；在 config.plugins 里写本地 .mjs 或 npm 包）'))
    for (const plugin of caps.plugins) console.log(`${plugin.name}${plugin.description === undefined ? '' : ui.dim(` — ${plugin.description}`)}`)

    section(`MCP（${caps.mcp.length}）`)
    if (caps.mcp.length === 0) console.log(ui.dim('（无；在 config.mcpServers 里配 stdio server）'))
    for (const server of caps.mcp) {
      console.log(
        `${server.name.padEnd(18)} ${server.ok ? ui.green('connected') : ui.red('failed')} ${ui.dim(server.ok ? `${server.tools.length} 个工具` : server.error ?? '')}`,
      )
    }

    section('运行参数')
    console.log(`压缩      ${caps.compaction.enabled ? `开启 · 阈值 ${formatCount(caps.compaction.maxContextTokens)} token · 保留尾部 ${caps.compaction.keepTail}` : '关闭'}`)
    console.log(`多智能体  ${caps.multiAgent.enabled ? `开启 · 并发 ${caps.multiAgent.maxConcurrent} · 深度 ${caps.multiAgent.maxDepth}` : '关闭'}`)
    console.log(`记忆      ${caps.memory.enabled ? `开启 · ${caps.memory.docs} 片段 / ${caps.memory.terms} 词条` : '关闭'}`)
    return 0
  } catch (error) {
    printError(error)
    return 1
  }
}

export async function commandConfig(options: CliOptions): Promise<number> {
  try {
    const loaded = loadConfig({
      ...(options.workspace === undefined ? {} : { cwd: options.workspace }),
      flags: buildConfigFlags(options),
    })
    console.log(ui.bold('生效配置') + ui.dim(`（PorterAI Harness v${VERSION}）`))
    console.log(ui.dim(`合并顺序：${loaded.sources.join(' → ')}`))
    if (loaded.warnings.length > 0) {
      console.log(ui.yellow('\n警告：'))
      for (const warning of loaded.warnings) console.log(`  ! ${warning}`)
    }
    const config = loaded.config
    console.log('')
    console.table({
      workspace: config.workspace,
      stateDir: config.stateDir,
      config: config.configPath ?? '（未使用配置文件）',
      provider: config.provider,
      model: config.model,
      baseUrl:
        resolveBaseUrl(config.provider, config.baseUrl) === config.baseUrl
          ? config.baseUrl
          : `${config.baseUrl}（实际 ${resolveBaseUrl(config.provider, config.baseUrl)}）`,
      apiKey: `${maskSecret(config.apiKey)}（env ${config.apiKeyEnv} / ~/.porterai/credentials.json）`,
      sandbox: describeSandbox(config.sandbox),
      approval: config.approval,
      maxSteps: String(config.maxSteps),
      toolOrder: config.toolOrder === undefined ? '（默认：名称字典序）' : config.toolOrder.join(', '),
      streaming: String(config.streaming),
      toolTimeout: formatDuration(config.toolTimeoutMs),
      compaction: `${config.compaction.enabled ? 'on' : 'off'} @ ${config.compaction.maxContextTokens} tokens`,
      multiAgent: `${config.multiAgent.enabled ? 'on' : 'off'} · concurrency ${config.multiAgent.maxConcurrent}`,
      memory: config.memory.enabled ? 'on' : 'off',
      server: `${config.server.host}:${config.server.port}${config.server.token === undefined ? '' : '（token 已设置）'}`,
      skillsDirs: config.skillsDirs.join(', ') || '（无）',
      plugins: config.plugins.join(', ') || '（无）',
      mcpServers: config.mcpServers.map((server) => server.name).join(', ') || '（无）',
    })
    section('可用 provider')
    for (const provider of describeProviders()) {
      console.log(
        `${provider.id.padEnd(11)} ${ui.dim(provider.label)}${provider.baseUrl === undefined ? '' : ui.dim(` · ${provider.baseUrl}`)}`,
      )
    }
    return 0
  } catch (error) {
    printError(error)
    return 1
  }
}
