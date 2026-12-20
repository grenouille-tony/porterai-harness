/**
 * CLI · doctor：一次把"为什么跑不起来"检查清楚
 *
 * 检查项：Node 版本、工作目录/状态目录可写、配置来源与告警、API key、能力装配
 * （插件/技能/MCP）、会话文件完整性、daemon 锁。
 *
 * 输出分三级：✓ 正常  ! 注意（不阻塞）  ✗ 失败（退出码 1）。
 */

import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { maskSecret } from '../../core/config.js'
import { VERSION } from '../../core/version.js'
import { describeProviders } from '../../llm/registry.js'
import type { CliOptions } from '../args.js'
import { buildConfigFlags, printError } from '../context.js'
import { createApp } from '../context.js'
import { section, ui } from '../ui.js'

interface CheckResult {
  level: 'ok' | 'warn' | 'fail'
  label: string
  detail?: string
}

export async function commandDoctor(options: CliOptions): Promise<number> {
  const results: CheckResult[] = []
  const ok = (label: string, detail?: string): void => {
    results.push({ level: 'ok', label, ...(detail === undefined ? {} : { detail }) })
  }
  const warn = (label: string, detail?: string): void => {
    results.push({ level: 'warn', label, ...(detail === undefined ? {} : { detail }) })
  }
  const fail = (label: string, detail?: string): void => {
    results.push({ level: 'fail', label, ...(detail === undefined ? {} : { detail }) })
  }

  console.log(ui.bold(`PorterAI Harness doctor`) + ui.dim(` v${VERSION}`))

  // 1. 运行时
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  if (major > 20 || (major === 20 && minor >= 11)) {
    ok('Node.js', `v${process.versions.node}（要求 >= 20.11）`)
  } else {
    fail('Node.js', `v${process.versions.node} 过低；请升级到 20.11+（推荐 22 LTS）`)
  }
  ok('平台', `${process.platform} ${process.arch} · ${process.execPath}`)

  // 2. 配置
  let context: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    context = await createApp({ ...options, json: true })
    const config = context.config
    ok('配置', config.configPath ?? '未使用配置文件（使用默认值 + 环境变量）')
    for (const warning of context.loaded.warnings) warn('配置告警', warning)
    if (config.configSources.length > 1) ok('配置来源', config.configSources.join(' → '))

    // 3. 目录可写
    try {
      accessSync(config.workspace, constants.W_OK)
      const probe = join(config.workspace, `.porterai-doctor-${process.pid}.tmp`)
      writeFileSync(probe, 'ok', 'utf8')
      rmSync(probe, { force: true })
      ok('工作目录可写', config.workspace)
    } catch (error) {
      fail('工作目录不可写', `${config.workspace}（${error instanceof Error ? error.message : String(error)}）`)
    }
    try {
      accessSync(config.stateDir, constants.W_OK)
      ok('状态目录可写', config.stateDir)
    } catch {
      fail('状态目录不可写', config.stateDir)
    }

    // 4. 凭据
    if (config.provider === 'mock') {
      ok('模型', '离线 mock 模式（--mock），不检查 API key')
    } else {
      const providers = describeProviders().find((provider) => provider.id === config.provider)
      if (config.apiKey === '') {
        fail(
          'API key',
          `未找到 ${config.apiKeyEnv}。设置环境变量、运行 porterai auth set，或先用 --mock 离线体验。`,
        )
      } else {
        ok('API key', `${maskSecret(config.apiKey)}（provider ${providers?.label ?? config.provider}）`)
      }
      ok('模型端点', `${config.baseUrl} · ${config.model} · 超时 ${config.requestTimeoutMs}ms`)
    }

    // 5. 能力装配
    ok('工具', `${context.app.capabilities().tools.length} 个（内置 + 插件 + MCP）`)
    if (context.app.skills.length === 0) {
      warn('技能', '没有发现技能；把 SKILL.md 放进 skills/<name>/ 即可（porterai init 会生成示例）')
    } else {
      ok('技能', context.app.skills.map((skill) => skill.name).join(', '))
    }
    if (context.app.plugins.length > 0) ok('插件', context.app.plugins.map((plugin) => plugin.name).join(', '))
    for (const failure of context.app.mcpFailures) {
      warn('MCP 连接失败', `${failure.name}: ${failure.error}`)
    }
    if (context.app.mcp.length > 0) {
      ok('MCP', context.app.mcp.map((connection) => `${connection.serverName}(${connection.tools.length})`).join(', '))
    }

    // 6. 会话完整性
    const sessions = context.app.store.list()
    const audit = context.app.store.audit()
    const broken = audit.filter((entry) => !entry.ok)
    if (sessions.length === 0) {
      ok('会话', '还没有会话（正常）')
    } else if (broken.length === 0) {
      ok('会话', `${sessions.length} 个，全部可读`)
    } else {
      warn('会话', `${broken.length}/${audit.length} 个有问题：${broken.map((entry) => entry.id).join(', ')}`)
      for (const entry of broken) {
        for (const problem of entry.problems) console.log(ui.dim(`      ${entry.id}: ${problem}`))
      }
    }

    // 7. daemon 锁
    const daemonLock = join(config.stateDir, 'daemon.lock')
    if (existsSync(daemonLock)) {
      try {
        const record = JSON.parse(readFileSync(daemonLock, 'utf8')) as { pid?: number }
        warn('daemon', `锁文件存在（pid=${record.pid ?? '?'}）；如果进程已退出可删除 ${daemonLock}`)
      } catch {
        warn('daemon', `锁文件损坏：${daemonLock}`)
      }
    } else {
      ok('daemon', '未运行（需要定时任务时用 porterai daemon）')
    }

    // 8. 临时目录（spill 会用到）
    try {
      const dir = mkdtempSync(join(tmpdir(), 'porterai-doctor-'))
      rmSync(dir, { recursive: true, force: true })
      ok('临时目录', tmpdir())
    } catch {
      warn('临时目录', '系统临时目录不可写（影响 MCP/子进程，不影响会话）')
    }
  } catch (error) {
    fail('启动检查', error instanceof Error ? error.message : String(error))
  } finally {
    await context?.app.close()
  }

  section('检查结果')
  for (const result of results) {
    const icon =
      result.level === 'ok' ? ui.green('✓') : result.level === 'warn' ? ui.yellow('!') : ui.red('✗')
    console.log(`${icon} ${result.label}${result.detail === undefined ? '' : ui.dim(` — ${result.detail}`)}`)
  }
  const failures = results.filter((result) => result.level === 'fail').length
  const warnings = results.filter((result) => result.level === 'warn').length
  console.log('')
  if (failures === 0) {
    console.log(
      `${ui.green('环境可用')}${warnings === 0 ? '' : ui.yellow(`（${warnings} 项注意）`)}。下一步：${ui.cyan('porterai demo')} 或 ${ui.cyan('porterai serve')}`,
    )
    return 0
  }
  console.log(ui.red(`${failures} 项失败` + (warnings === 0 ? '' : `，${warnings} 项注意`)))
  return 1
}

export function printDoctorFailure(error: unknown): void {
  printError(error)
}
