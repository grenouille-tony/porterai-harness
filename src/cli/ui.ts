/**
 * PorterAI Harness · 终端 UI
 *
 * 只做三件事：颜色、格式化、稳定的输出形状。所有颜色在非 TTY / NO_COLOR / --json
 * 下自动关闭，保证 CI 日志与管道输出可读。
 */

import { PRODUCT, VERSION } from '../core/version.js'
import type { TokenUsage } from '../core/types.js'

const useColor =
  process.env.NO_COLOR === undefined &&
  process.env.FORCE_COLOR !== '0' &&
  (process.stdout.isTTY === true || process.env.FORCE_COLOR !== undefined)

function wrap(code: string, text: string): string {
  return useColor ? `\u001B[${code}m${text}\u001B[0m` : text
}

export const ui = {
  bold: (text: string) => wrap('1', text),
  dim: (text: string) => wrap('2', text),
  red: (text: string) => wrap('31', text),
  green: (text: string) => wrap('32', text),
  yellow: (text: string) => wrap('33', text),
  blue: (text: string) => wrap('34', text),
  magenta: (text: string) => wrap('35', text),
  cyan: (text: string) => wrap('36', text),
  gray: (text: string) => wrap('90', text),
  inverse: (text: string) => wrap('7', text),
}

export function banner(): string {
  return `${ui.bold(PRODUCT)} ${ui.dim(`v${VERSION}`)}`
}

export function printBanner(): void {
  console.log(banner())
}

export function info(message: string): void {
  console.log(ui.dim(`· ${message}`))
}

export function success(message: string): void {
  console.log(`${ui.green('✓')} ${message}`)
}

export function warn(message: string): void {
  console.error(`${ui.yellow('!')} ${message}`)
}

export function fail(message: string): void {
  console.error(`${ui.red('✗')} ${message}`)
}

export function section(title: string): void {
  console.log(`\n${ui.bold(title)}`)
  console.log(ui.dim('─'.repeat(Math.min(72, Math.max(20, title.length + 8)))))
}

export function kv(label: string, value: string): void {
  console.log(`${ui.dim(label.padEnd(12))} ${value}`)
}

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1_000)
  return `${minutes}m${String(seconds).padStart(2, '0')}s`
}

export function formatCount(n: number): string {
  if (n < 1_000) return String(n)
  if (n < 1_000_000) return `${(n / 1_000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

export function formatCacheHit(usage: TokenUsage): string {
  if (usage.cacheHitTokens === undefined) return ''
  const total =
    usage.cacheMissTokens === undefined ? usage.input : usage.cacheHitTokens + usage.cacheMissTokens
  const rate = total > 0 ? (usage.cacheHitTokens / total) * 100 : 0
  return `缓存命中 ${formatCount(usage.cacheHitTokens)}（${rate.toFixed(1)}%）`
}

export function formatTime(epochMs: number): string {
  const date = new Date(epochMs)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function truncate(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

export function firstLine(text: string, limit = 100): string {
  return truncate(text.split(/\r?\n/, 1)[0] ?? '', limit)
}

export function statusIcon(isError: boolean): string {
  return isError ? ui.red('✗') : ui.green('✓')
}

export function separator(): void {
  console.log(ui.dim('─'.repeat(64)))
}
