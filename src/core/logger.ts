/**
 * PorterAI Harness · 结构化日志
 *
 * 目的不是"多写点日志"，而是**出事时能定位**：
 *   - JSONL：一行一个事件，机器可读，`jq`/PowerShell 都能筛；
 *   - 按天分文件：`.porterai/logs/harness-2026-12-12.jsonl`；
 *   - 默认脱敏：密钥/令牌不会进日志；
 *   - 控制台输出与日志分离：CLI 的人类可读输出不受影响。
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { redact } from '../security/redact.js'
import type { LogLevel } from './config.js'

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface LogFields {
  [key: string]: unknown
}

export class Logger {
  private readonly dir: string
  private readonly level: LogLevel
  private readonly scope: string
  private day = ''

  constructor(options: { dir?: string; level?: LogLevel; scope?: string }) {
    this.dir = options.dir ?? ''
    this.level = options.level ?? 'info'
    this.scope = options.scope ?? 'app'
    if (this.dir !== '') mkdirSync(this.dir, { recursive: true })
  }

  child(scope: string): Logger {
    const child = new Logger({ dir: this.dir, level: this.level, scope: `${this.scope}/${scope}` })
    child.day = this.day
    return child
  }

  debug(message: string, fields?: LogFields): void {
    this.write('debug', message, fields)
  }

  info(message: string, fields?: LogFields): void {
    this.write('info', message, fields)
  }

  warn(message: string, fields?: LogFields): void {
    this.write('warn', message, fields)
  }

  error(message: string, fields?: LogFields): void {
    this.write('error', message, fields)
  }

  private write(level: LogLevel, message: string, fields?: LogFields): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) return
    const record = {
      ts: new Date().toISOString(),
      level,
      scope: this.scope,
      msg: redact(message),
      ...(fields === undefined ? {} : { fields: redact(fields) }),
    }
    if (this.dir === '') return
    const today = new Date().toISOString().slice(0, 10)
    const path = join(this.dir, `harness-${today}.jsonl`)
    try {
      appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // 日志失败不能影响主流程（磁盘满、只读挂载等）。
    }
  }
}

/** 无盘日志：测试与库嵌入时用。 */
export class NullLogger extends Logger {
  constructor() {
    super({ dir: '', level: 'error', scope: 'null' })
  }
}
