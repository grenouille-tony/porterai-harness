/**
 * CLI 组合根：把参数 → 配置 → app 串起来，并安装审批通道。
 *
 * 所有命令都从这里拿 app，保证"CLI 跑的东西"和"Web/daemon 跑的东西"是同一套循环。
 */

import { createInterface } from 'node:readline/promises'
import { HarnessError, errorHint, describeError } from '../core/errors.js'
import { loadConfig, type ConfigFlagOverrides, type HarnessConfig, type LoadedConfig } from '../core/config.js'
import { printBanner, warn, ui } from './ui.js'
import type { CliOptions } from './args.js'
import type { QuestionAnswer, QuestionOption } from '../core/types.js'
import { PorterAI } from '../app.js'

export interface CliContext {
  options: CliOptions
  loaded: LoadedConfig
  config: HarnessConfig
  app: PorterAI
}

export function buildConfigFlags(options: CliOptions): ConfigFlagOverrides {
  return {
    ...(options.config === undefined ? {} : { configPath: options.config }),
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    ...(options.approval === undefined ? {} : { approval: options.approval }),
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    ...(options.timeoutMs === undefined ? {} : { toolTimeoutMs: options.timeoutMs }),
    ...(options.stream === undefined ? {} : { stream: options.stream }),
    ...(options.host === undefined ? {} : { serverHost: options.host }),
    ...(options.port === undefined ? {} : { serverPort: options.port }),
    ...(options.token === undefined ? {} : { serverToken: options.token }),
    ...(options.mock ? { provider: 'mock' } : {}),
  }
}

export async function createApp(options: CliOptions, extra: { isolatedEnv?: boolean } = {}): Promise<CliContext> {
  const loaded = loadConfig({
    ...(options.workspace === undefined ? {} : { cwd: options.workspace }),
    flags: buildConfigFlags(options),
  })
  if (!options.json && loaded.warnings.length > 0) {
    for (const warning of loaded.warnings) warn(warning)
  }
  const app = await PorterAI.create(loaded.config)
  return { options, loaded, config: loaded.config, app }
}

/** 安装 CLI 审批通道；`--approve` 自动批准，非 TTY 默认 fail-closed。 */
export function installApprovalChannel(app: PorterAI, options: CliOptions): void {
  if (options.approve) {
    app.approvalBroker.setChannel((request) => {
      console.log(ui.yellow(`\n[自动批准] ${request.tool}：${request.reason}`))
      app.approvalBroker.resolve(request.id, true, 'cli-auto')
    })
    return
  }
  if (process.stdin.isTTY !== true || options.json) return
  app.approvalBroker.setChannel((request) => {
    void (async () => {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const answer = await rl.question(
          `\n${ui.yellow('需要批准')} ${ui.bold(request.tool)}\n  ${request.reason}\n  批准？[y/N] `,
        )
        app.approvalBroker.resolve(request.id, /^y(es)?$/i.test(answer.trim()), 'cli')
      } catch {
        app.approvalBroker.resolve(request.id, false, 'cli-error')
      } finally {
        rl.close()
      }
    })()
  })
}

/**
 * 安装 CLI 提问通道：把模型的 ask_user_question 变成终端里的逐题提问。
 * `--approve` 不自动回答问题（"批准调用"不等于"替用户做决定"）；
 * 非 TTY 或 `--json` 不安装，工具会返回 QUESTION_UNAVAILABLE。
 */
export function installQuestionChannel(app: PorterAI, options: CliOptions): void {
  if (process.stdin.isTTY !== true || options.json) return
  app.questionBroker.setChannel((request) => {
    void (async () => {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const answers: QuestionAnswer[] = []
      try {
        console.log(`\n${ui.cyan('模型想问你')}`)
        for (const question of request.questions) {
          const header = question.header === undefined ? '' : ui.dim(`[${question.header}] `)
          console.log(`${header}${ui.bold(question.question)}`)
          const choices = question.options ?? []
          choices.forEach((option, index) => {
            const description = option.description === undefined ? '' : ui.dim(` — ${option.description}`)
            console.log(`  ${index + 1}) ${option.label}${description}`)
          })
          const hint =
            choices.length === 0
              ? '回答（回车跳过）› '
              : `${question.multiSelect === true ? '选编号（逗号分隔）或输入回答' : '选编号或输入回答'}（回车跳过）› `
          const raw = (await rl.question(hint)).trim()
          if (raw === '') {
            answers.push({ id: question.id, selected: [] })
            continue
          }
          const picked = parseChoices(raw, choices, question.multiSelect === true)
          answers.push(
            picked === undefined
              ? { id: question.id, selected: [], custom: raw }
              : { id: question.id, selected: picked },
          )
        }
        app.questionBroker.resolve(request.id, answers, 'cli')
      } catch {
        app.questionBroker.cancel(request.id, 'cli-error')
      } finally {
        rl.close()
      }
    })()
  })
}

/** 把终端输入解析成选项：全是合法编号才算选选项，否则当作自定义回答。 */
function parseChoices(raw: string, choices: readonly QuestionOption[], multiSelect: boolean): string[] | undefined {
  if (choices.length === 0) return undefined
  const tokens = raw.split(/[,，\s]+/).filter((token) => token !== '')
  if (tokens.length === 0) return undefined
  const picked: string[] = []
  for (const token of tokens) {
    const index = Number(token)
    if (!Number.isInteger(index) || index < 1 || index > choices.length) return undefined
    const label = choices[index - 1]?.label
    if (label !== undefined && !picked.includes(label)) picked.push(label)
  }
  if (picked.length === 0) return undefined
  return multiSelect ? picked : picked.slice(0, 1)
}

export function printError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`\n${ui.red('✗')} ${message}`)
  const hint = error instanceof HarnessError ? errorHint(error) : undefined
  if (hint !== undefined) console.error(ui.dim(`  → ${hint}`))
  if (process.env.PORTERAI_DEBUG === '1' && error instanceof Error && error.stack !== undefined) {
    console.error(ui.dim(error.stack))
  }
  if (!(error instanceof HarnessError) && process.env.PORTERAI_DEBUG !== '1') {
    console.error(ui.dim('  设置 PORTERAI_DEBUG=1 查看完整堆栈。'))
  }
}

export function printBootLine(context: CliContext): void {
  const { config } = context
  printBanner()
  console.log(
    ui.dim(
      `${config.provider}:${config.model} · ${config.sandbox} · 审批 ${config.approval} · ${config.workspace}`,
    ),
  )
}

export { describeError }
