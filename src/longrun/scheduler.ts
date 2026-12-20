/**
 * PorterAI Harness · 定时任务（scheduler）
 *
 * 真实调度要面对"机器睡了 3 小时"：恢复后应**补发**错过的触发，而不是只跑一次然后
 * 跳到未来（漏巡检比多跑一次更糟）。所以 `due(now)` 是推进式的，并报告 missed 次数。
 *
 * RRULE 支持一个**明确子集**（不是完整 RFC5545，够日常用）：
 *   FREQ=MINUTELY|HOURLY|DAILY|WEEKLY
 *   INTERVAL=n
 *   BYHOUR=9,18  BYMINUTE=0,30   （DAILY / WEEKLY）
 *   BYDAY=MO,TU,WE,TH,FR         （WEEKLY）
 * 时间按**主机本地时区**计算（含 DST 的自然日边界），不引入时区库。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { HarnessError } from '../core/errors.js'

export type Frequency = 'MINUTELY' | 'HOURLY' | 'DAILY' | 'WEEKLY'

export interface ParsedRule {
  freq: Frequency
  interval: number
  byHour?: number[]
  byMinute?: number[]
  byDay?: number[]
}

export type ScheduleTarget = { kind: 'new' } | { kind: 'session'; sessionId: string }

export interface ScheduleEntry {
  id: string
  rrule: string
  task: string
  target: ScheduleTarget
  /** 解析后的规则（保存时一起存，避免每次重解析） */
  parsed: ParsedRule
  /** 锚点：用于计算 INTERVAL 的相位 */
  anchor: number
  nextAt: number
  enabled: boolean
  createdAt: number
  lastFiredAt?: number
  missed?: number
}

interface SchedulesFile {
  version: 1
  entries: ScheduleEntry[]
}

const DAY_MS = 86_400_000
const WEEKDAYS: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 }

export function parseRrule(raw: string): ParsedRule {
  const text = raw.trim().toUpperCase()
  if (text === '' || text.startsWith('RRULE:')) {
    // 兼容 `RRULE:FREQ=...` 写法
    raw = text.replace(/^RRULE:/, '')
  }
  const parts = raw.split(';').filter((part) => part.trim() !== '')
  const fields = new Map<string, string>()
  for (const part of parts) {
    const [key, value] = part.split('=')
    if (key === undefined || value === undefined) throw new HarnessError('CONFIG_INVALID', `无法解析 rrule: ${raw}`)
    fields.set(key.trim().toUpperCase(), value.trim().toUpperCase())
  }
  const freq = fields.get('FREQ')
  if (freq !== 'MINUTELY' && freq !== 'HOURLY' && freq !== 'DAILY' && freq !== 'WEEKLY') {
    throw new HarnessError('CONFIG_INVALID', `rrule 缺少合法 FREQ（MINUTELY|HOURLY|DAILY|WEEKLY）：${raw}`)
  }
  const interval = Number(fields.get('INTERVAL') ?? '1')
  if (!Number.isInteger(interval) || interval < 1 || interval > 1000) {
    throw new HarnessError('CONFIG_INVALID', `rrule INTERVAL 必须是 1..1000：${raw}`)
  }
  const byHour = parseNumberList(fields.get('BYHOUR'), 0, 23, 'BYHOUR', raw)
  const byMinute = parseNumberList(fields.get('BYMINUTE'), 0, 59, 'BYMINUTE', raw)
  const byDayRaw = fields.get('BYDAY')
  const byDay = byDayRaw === undefined ? undefined : parseByDay(byDayRaw, raw)
  if ((freq === 'MINUTELY' || freq === 'HOURLY') && (byHour !== undefined || byMinute !== undefined || byDay !== undefined)) {
    throw new HarnessError('CONFIG_INVALID', `FREQ=${freq} 不支持 BYHOUR/BYMINUTE/BYDAY：${raw}`)
  }
  if (freq === 'DAILY' && byDay !== undefined) {
    throw new HarnessError('CONFIG_INVALID', `FREQ=DAILY 不支持 BYDAY，请用 WEEKLY：${raw}`)
  }
  return {
    freq,
    interval,
    ...(byHour === undefined ? {} : { byHour }),
    ...(byMinute === undefined ? {} : { byMinute }),
    ...(byDay === undefined ? {} : { byDay }),
  }
}

function parseNumberList(
  raw: string | undefined,
  min: number,
  max: number,
  name: string,
  rule: string,
): number[] | undefined {
  if (raw === undefined) return undefined
  const values = raw.split(',').map((item) => Number(item))
  if (values.some((value) => !Number.isInteger(value) || value < min || value > max)) {
    throw new HarnessError('CONFIG_INVALID', `rrule ${name} 必须是 ${min}..${max} 的整数列表：${rule}`)
  }
  return [...new Set(values)].sort((a, b) => a - b)
}

function parseByDay(raw: string, rule: string): number[] {
  const days = raw.split(',').map((item) => WEEKDAYS[item.trim()])
  if (days.some((day) => day === undefined)) {
    throw new HarnessError('CONFIG_INVALID', `rrule BYDAY 只支持 SU,MO,TU,WE,TH,FR,SA：${rule}`)
  }
  return [...new Set(days as number[])].sort((a, b) => a - b)
}

function localMidnight(time: number): Date {
  const date = new Date(time)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

function dateOnlyUtc(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
}

/** 计算严格晚于 `after` 的下一次触发时间。 */
export function nextOccurrence(parsed: ParsedRule, after: number, anchor: number): number {
  const start = Math.max(after, anchor - 1)
  if (parsed.freq === 'MINUTELY' || parsed.freq === 'HOURLY') {
    const step = (parsed.freq === 'MINUTELY' ? 60_000 : 3_600_000) * parsed.interval
    const base = Math.max(anchor, start + 1)
    const offset = base - anchor
    const periods = Math.ceil(offset / step)
    return anchor + periods * step
  }

  const anchorDate = new Date(anchor)
  const anchorMidnight = localMidnight(anchor)
  const defaultHours = parsed.byHour ?? [anchorDate.getHours()]
  const defaultMinutes = parsed.byMinute ?? [anchorDate.getMinutes()]
  const anchorDow = anchorDate.getDay()
  const anchorWeekStart = dateOnlyUtc(anchorMidnight) - ((anchorDow + 6) % 7) * DAY_MS

  for (let dayOffset = 0; dayOffset <= 4000; dayOffset += 1) {
    const day = new Date(anchorMidnight.getFullYear(), anchorMidnight.getMonth(), anchorMidnight.getDate() + dayOffset)
    const dayDelta = Math.round((dateOnlyUtc(day) - dateOnlyUtc(anchorMidnight)) / DAY_MS)

    if (parsed.freq === 'DAILY') {
      if (dayDelta % parsed.interval !== 0) continue
    } else {
      const weekStart = dateOnlyUtc(day) - ((day.getDay() + 6) % 7) * DAY_MS
      const weekDelta = Math.round((weekStart - anchorWeekStart) / (7 * DAY_MS))
      if (weekDelta % parsed.interval !== 0) continue
      const allowedDays = parsed.byDay ?? [anchorDow]
      if (!allowedDays.includes(day.getDay())) continue
    }

    for (const hour of defaultHours) {
      for (const minute of defaultMinutes) {
        const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0).getTime()
        if (candidate > after && candidate >= anchor) return candidate
      }
    }
  }
  throw new HarnessError('CONFIG_INVALID', `无法计算下一次触发（rrule=${JSON.stringify(parsed)}）`)
}

export function describeRule(parsed: ParsedRule): string {
  const every = parsed.interval === 1 ? '每' : `每 ${parsed.interval} `
  const unit =
    parsed.freq === 'MINUTELY'
      ? '分钟'
      : parsed.freq === 'HOURLY'
        ? '小时'
        : parsed.freq === 'DAILY'
          ? '天'
          : '周'
  const parts = [`${every}${unit}`]
  if (parsed.byDay !== undefined) {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    parts.push(parsed.byDay.map((day) => names[day] ?? String(day)).join('、'))
  }
  if (parsed.byHour !== undefined) parts.push(`在 ${parsed.byHour.map((h) => String(h).padStart(2, '0')).join('/')} 点`)
  if (parsed.byMinute !== undefined) parts.push(`${parsed.byMinute.map((m) => String(m).padStart(2, '0')).join('/')} 分`)
  return parts.join('，')
}

export class ScheduleStore {
  private readonly path: string
  private readonly entries = new Map<string, ScheduleEntry>()
  private counter = 0

  constructor(path: string) {
    this.path = path
    this.load()
  }

  private load(): void {
    if (!existsSync(this.path)) return
    let parsed: SchedulesFile
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8')) as SchedulesFile
    } catch (error) {
      throw new HarnessError('STATE_CORRUPT', `定时任务文件损坏：${this.path}`, { cause: error })
    }
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      throw new HarnessError('STATE_CORRUPT', `定时任务文件版本不支持：${this.path}`)
    }
    for (const entry of parsed.entries) {
      this.entries.set(entry.id, entry)
      const numeric = Number(entry.id.replace(/^sched-/, ''))
      if (Number.isFinite(numeric)) this.counter = Math.max(this.counter, numeric)
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const data: SchedulesFile = { version: 1, entries: [...this.entries.values()] }
    const temp = `${this.path}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    renameSync(temp, this.path)
  }

  add(input: { rrule: string; task: string; target?: ScheduleTarget; now?: number }): ScheduleEntry {
    const now = input.now ?? Date.now()
    const task = input.task.trim()
    if (task === '') throw new HarnessError('CONFIG_INVALID', '定时任务的 task 不能为空')
    const parsed = parseRrule(input.rrule)
    this.counter += 1
    const entry: ScheduleEntry = {
      id: `sched-${this.counter}`,
      rrule: input.rrule,
      task,
      target: input.target ?? { kind: 'new' },
      parsed,
      anchor: now,
      nextAt: nextOccurrence(parsed, now, now),
      enabled: true,
      createdAt: now,
    }
    this.entries.set(entry.id, entry)
    this.save()
    return entry
  }

  list(): ScheduleEntry[] {
    return [...this.entries.values()].sort((a, b) => a.nextAt - b.nextAt)
  }

  get(id: string): ScheduleEntry | undefined {
    return this.entries.get(id)
  }

  remove(id: string): boolean {
    const removed = this.entries.delete(id)
    if (removed) this.save()
    return removed
  }

  setEnabled(id: string, enabled: boolean, now = Date.now()): ScheduleEntry {
    const entry = this.entries.get(id)
    if (entry === undefined) throw new HarnessError('CONFIG_INVALID', `未知定时任务: ${id}`)
    entry.enabled = enabled
    if (enabled) entry.nextAt = nextOccurrence(entry.parsed, now, entry.anchor)
    this.save()
    return entry
  }

  /**
   * 取出到点的规则，并推进到下一次。每条规则最多返回一次；`missed` 表示这次
   * 推进过程中跨过了多少个触发点（停机恢复时 >1）。
   */
  due(now: number): Array<{ entry: ScheduleEntry; scheduledFor: number; missed: number }> {
    const fired: Array<{ entry: ScheduleEntry; scheduledFor: number; missed: number }> = []
    let changed = false
    for (const entry of this.entries.values()) {
      if (!entry.enabled || entry.nextAt > now) continue
      const scheduledFor = entry.nextAt
      let missed = 0
      while (entry.nextAt <= now && missed < 1000) {
        entry.nextAt = nextOccurrence(entry.parsed, entry.nextAt, entry.anchor)
        missed += 1
      }
      entry.lastFiredAt = now
      entry.missed = missed
      fired.push({ entry, scheduledFor, missed })
      changed = true
    }
    if (changed) this.save()
    return fired
  }
}
