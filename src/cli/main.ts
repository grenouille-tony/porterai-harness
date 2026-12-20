#!/usr/bin/env node
/**
 * PorterAI Harness · CLI 入口
 *
 * 组合顺序：解析参数 → 分发命令 → 命令内部建 config/app → 跑完关资源。
 * 所有命令的错误都收敛到 `printError`，退出码 0/1（脚本友好）。
 */

import { parseArgs, type CliOptions } from './args.js'
import { printError } from './context.js'
import { PRODUCT, VERSION } from '../core/version.js'
import { commandRun, commandChat, commandResume } from './commands/run.js'
import {
  commandCapabilities,
  commandConfig,
  commandInspect,
  commandProject,
  commandPrompt,
  commandReplay,
  commandSessions,
} from './commands/inspect.js'
import { commandServe } from './commands/serve.js'
import { commandDoctor } from './commands/doctor.js'
import { commandInit } from './commands/init.js'
import { commandDemo } from './commands/demo.js'
import { commandAuth } from './commands/auth.js'
import { commandDaemon, commandGoal, commandMemory, commandSchedule } from './commands/longrun.js'

export const HELP = `${PRODUCT} v${VERSION} — 本地优先的生产级 AI agent harness

用法:
  porterai [run] [任务...]            新建会话跑一轮（默认命令）
  porterai chat                       交互式对话（/help 看命令）
  porterai resume <id> [任务...]      恢复会话；自动修复崩溃尾部
  porterai start                      一键启动 Web UI 并打开浏览器
  porterai serve [--port 5678]        启动 Web UI（HTTP + SSE）
  porterai sessions                   列出会话
  porterai replay <id>                重放对话（不调用模型）
  porterai inspect <id>               事件表 + surface + 用量
  porterai project <id>               打印 UI 投影（与 Web 同一份逻辑）
  porterai prompt                     查看分段组装的系统提示词
  porterai capabilities               列出工具/技能/插件/MCP 及其来源
  porterai config                     打印生效配置与合并顺序（密钥脱敏）
  porterai doctor                     环境体检（Node/目录/key/能力/会话完整性）
  porterai init [目录]                生成配置、PORTERAI.md、示例技能
  porterai demo [tour|security|multi|resume|mcp|longrun|all]
                                      离线演示（不需要 API key）
  porterai goal <create|list|show|update|run> ...
                                      跨轮目标（完成/受阻显式记录）
  porterai schedule <add|list|remove|enable|disable> ...
                                      定时任务（RRULE 子集，停机补发）
  porterai memory <search|reindex|stats>
                                      跨会话检索证据
  porterai daemon [--goals]           后台循环：定时任务 +（可选）目标续跑
  porterai auth <set|status|clear>    API key 存取
  porterai version | help

常用选项:
  --config=PATH       指定配置文件（默认 ./porterai.config.json）
  --cwd=PATH          工作目录（默认当前目录）
  --provider=ID       deepseek | openai | openrouter | ollama | lmstudio | vllm | mock
  --model=NAME        模型名（默认 deepseek-chat）
  --base-url=URL      自定义 OpenAI 兼容端点
  --mock              离线模式，不调用真实模型
  --sandbox=MODE      read-only | workspace-write | danger-full-access
  --approval=MODE     auto | strict | off
  --approve           自动批准所有 ask（CI/演示用，谨慎）
  --read-only         等价于 --sandbox=read-only
  --danger            等价于 --sandbox=danger-full-access
  --max-steps=N       单轮最大步数
  --timeout=MS        单次工具执行超时
  --no-stream         关闭流式输出
  --json              机器可读输出（尽量）
  --verbose           打印工具流水线各阶段
  --open              启动 Web UI 后自动打开浏览器

环境变量:
  DEEPSEEK_API_KEY / PORTERAI_API_KEY   API key
  PORTERAI_MODEL / LLM_MODEL            模型
  PORTERAI_BASE_URL / LLM_BASE_URL      端点
  PORTERAI_SANDBOX                      沙箱模式
  PORTERAI_STATE_DIR                    状态目录（默认 <cwd>/.porterai）
  PORTERAI_HOME                         用户目录（默认 ~/.porterai）

示例:
  porterai init
  porterai auth set
  porterai run "读一下 README，总结这个项目并列出 3 个改进点"
  porterai serve
  porterai schedule add "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" "生成昨日进展摘要"
  porterai daemon --goals
`

async function main(): Promise<number> {
  const options: CliOptions = parseArgs(process.argv.slice(2))
  if (options.version || options.command === 'version') {
    console.log(VERSION)
    return 0
  }
  if (options.help || options.command === 'help') {
    console.log(HELP)
    return 0
  }

  switch (options.command) {
    case 'run': {
      const task =
        options.positionals.join(' ').trim() ||
        '先读一下工作目录里的 PORTERAI.md（如果有），然后总结这个项目是做什么的，并列出最重要的 5 个文件。'
      return await commandRun(options, task)
    }
    case 'chat':
      return await commandChat(options)
    case 'resume': {
      const [id, ...rest] = options.positionals
      if (id === undefined) {
        console.error('用法: porterai resume <会话id> [任务...]')
        return 1
      }
      return await commandResume(options, id, rest.join(' '))
    }
    case 'serve':
      return await commandServe(options)
    case 'start':
      return await commandServe({ ...options, open: true })
    case 'sessions':
    case 'list':
      return await commandSessions(options)
    case 'replay':
    case 'inspect':
    case 'project': {
      const id = options.positionals[0]
      if (id === undefined) {
        console.error(`用法: porterai ${options.command} <会话id>`)
        return 1
      }
      if (options.command === 'replay') return await commandReplay(options, id)
      if (options.command === 'inspect') return await commandInspect(options, id)
      return await commandProject(options, id)
    }
    case 'prompt':
      return await commandPrompt(options)
    case 'capabilities':
      return await commandCapabilities(options)
    case 'config':
      return await commandConfig(options)
    case 'doctor':
      return await commandDoctor(options)
    case 'init':
      return await commandInit(options)
    case 'demo':
      return await commandDemo(options)
    case 'goal':
      return await commandGoal(options)
    case 'schedule':
      return await commandSchedule(options)
    case 'memory':
      return await commandMemory(options)
    case 'daemon':
      return await commandDaemon(options)
    case 'auth':
      return await commandAuth(options)
    default:
      console.log(HELP)
      return 1
  }
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    printError(error)
    process.exitCode = 1
  })
