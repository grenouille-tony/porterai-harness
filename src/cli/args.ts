/**
 * PorterAI Harness · CLI 参数解析
 *
 * 零依赖、可预测：`--flag=value` 与 `--flag value` 都支持；未知 flag 直接报错
 * （拼错的参数静默忽略是 CLI 事故的常见来源）。
 */

import { HarnessError } from '../core/errors.js'

export interface CliOptions {
  command: string
  positionals: string[]
  config?: string
  workspace?: string
  provider?: string
  model?: string
  baseUrl?: string
  sandbox?: string
  approval?: string
  mock: boolean
  approve: boolean
  verbose: boolean
  json: boolean
  stream?: boolean
  maxSteps?: number
  timeoutMs?: number
  host?: string
  port?: number
  token?: string
  session?: string
  rounds?: number
  tickMs?: number
  goals: boolean
  yes: boolean
  open: boolean
  help: boolean
  version: boolean
}

export const COMMANDS = [
  'run',
  'chat',
  'serve',
  'start',
  'sessions',
  'list',
  'resume',
  'replay',
  'inspect',
  'project',
  'prompt',
  'capabilities',
  'config',
  'doctor',
  'init',
  'demo',
  'goal',
  'schedule',
  'memory',
  'daemon',
  'auth',
  'version',
  'help',
] as const

const BOOLEAN_FLAGS = new Set([
  'mock',
  'approve',
  'verbose',
  'json',
  'no-stream',
  'read-only',
  'danger',
  'open',
  'yes',
  'goals',
  'help',
  'version',
])

const VALUE_FLAGS = new Set([
  'config',
  'cwd',
  'workspace',
  'provider',
  'model',
  'base-url',
  'sandbox',
  'approval',
  'max-steps',
  'timeout',
  'host',
  'port',
  'token',
  'session',
  'rounds',
  'tick',
])

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    command: 'run',
    positionals: [],
    mock: false,
    approve: false,
    verbose: false,
    json: false,
    goals: false,
    yes: false,
    open: false,
    help: false,
    version: false,
  }
  const values = new Map<string, string>()
  let index = 0

  for (; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) break
    if (arg === '--') {
      options.positionals.push(...argv.slice(index + 1))
      break
    }
    if (!arg.startsWith('--')) {
      options.positionals.push(arg)
      continue
    }
    const withoutPrefix = arg.slice(2)
    const equals = withoutPrefix.indexOf('=')
    const name = equals === -1 ? withoutPrefix : withoutPrefix.slice(0, equals)
    const inlineValue = equals === -1 ? undefined : withoutPrefix.slice(equals + 1)

    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) throw new HarnessError('CONFIG_INVALID', `flag --${name} 不接受值`)
      applyBoolean(options, name)
      continue
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new HarnessError('CONFIG_INVALID', `未知参数 --${name}（porterai help 查看用法）`)
    }
    let value = inlineValue
    if (value === undefined) {
      index += 1
      value = argv[index]
      if (value === undefined || value.startsWith('--')) {
        throw new HarnessError('CONFIG_INVALID', `参数 --${name} 需要一个值`)
      }
    }
    values.set(name, value)
  }

  applyValues(options, values)
  const first = options.positionals[0]
  if (first !== undefined && (COMMANDS as readonly string[]).includes(first)) {
    options.command = first
    options.positionals.shift()
  }
  return options
}

function applyBoolean(options: CliOptions, name: string): void {
  switch (name) {
    case 'mock':
      options.mock = true
      return
    case 'approve':
      options.approve = true
      return
    case 'verbose':
      options.verbose = true
      return
    case 'json':
      options.json = true
      return
    case 'no-stream':
      options.stream = false
      return
    case 'read-only':
      options.sandbox = 'read-only'
      return
    case 'danger':
      options.sandbox = 'danger-full-access'
      return
    case 'open':
      options.open = true
      return
    case 'yes':
      options.yes = true
      return
    case 'goals':
      options.goals = true
      return
    case 'help':
      options.help = true
      return
    case 'version':
      options.version = true
      return
    default:
      throw new HarnessError('CONFIG_INVALID', `未知参数 --${name}`)
  }
}

function applyValues(options: CliOptions, values: Map<string, string>): void {
  const text = (name: string): string | undefined => values.get(name)
  const number = (name: string): number | undefined => {
    const raw = values.get(name)
    if (raw === undefined) return undefined
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) throw new HarnessError('CONFIG_INVALID', `--${name} 必须是数字`)
    return parsed
  }
  options.config = text('config')
  options.workspace = text('workspace') ?? text('cwd')
  options.provider = text('provider')
  options.model = text('model')
  options.baseUrl = text('base-url')
  const sandbox = text('sandbox')
  if (sandbox !== undefined) options.sandbox = sandbox
  options.approval = text('approval')
  options.maxSteps = number('max-steps')
  options.timeoutMs = number('timeout')
  options.host = text('host')
  options.port = number('port')
  options.token = text('token')
  options.session = text('session')
  options.rounds = number('rounds')
  options.tickMs = number('tick')
}
