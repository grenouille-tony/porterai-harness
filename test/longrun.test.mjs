import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore } from '../dist/longrun/goals.js'
import { ScheduleStore, parseRrule, nextOccurrence, describeRule } from '../dist/longrun/scheduler.js'
import { MemoryIndex } from '../dist/longrun/memory.js'
import { SessionStore } from '../dist/core/persistence.js'
import { Logger } from '../dist/core/logger.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'porterai-longrun-'))
}

const logger = new Logger({ dir: '', level: 'error' })

test('目标：状态只追加、轮次显式、可持久化恢复', () => {
  const dir = tempDir()
  const path = join(dir, 'goals.json')
  try {
    const store = new GoalStore(path)
    const goal = store.create('整理销售数据')
    assert.equal(goal.status, 'active')
    assert.match(store.nextRoundPrompt(goal.id), /第 1 轮/)
    assert.match(store.nextRoundPrompt(goal.id), /第 2 轮/)
    store.update(goal.id, 'blocked', '缺少出库数据')
    assert.equal(store.nextRoundPrompt(goal.id), null)
    store.update(goal.id, 'active')
    store.update(goal.id, 'complete')
    store.attachSession(goal.id, 's-1')

    const reloaded = new GoalStore(path)
    const loaded = reloaded.get(goal.id)
    assert.equal(loaded.status, 'complete')
    assert.equal(loaded.rounds, 2)
    assert.equal(loaded.sessionId, 's-1')
    assert.equal(loaded.changes.length, 4)
    assert.equal(loaded.changes.at(-1).status, 'complete')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('定时：RRULE 子集解析与非法规则', () => {
  const hourly = parseRrule('FREQ=HOURLY;INTERVAL=2')
  assert.equal(hourly.freq, 'HOURLY')
  assert.equal(hourly.interval, 2)
  const daily = parseRrule('RRULE:FREQ=DAILY;BYHOUR=9,18;BYMINUTE=0,30')
  assert.deepEqual(daily.byHour, [9, 18])
  assert.deepEqual(daily.byMinute, [0, 30])
  const weekly = parseRrule('FREQ=WEEKLY;BYDAY=MO,FR')
  assert.deepEqual(weekly.byDay, [1, 5])

  assert.throws(() => parseRrule('FREQ=YEARLY'), /FREQ/)
  assert.throws(() => parseRrule('FREQ=DAILY;INTERVAL=0'), /INTERVAL/)
  assert.throws(() => parseRrule('FREQ=DAILY;BYDAY=MO'), /不支持 BYDAY/)
  assert.throws(() => parseRrule('FREQ=WEEKLY;BYDAY=XX'), /BYDAY/)
  assert.match(describeRule(daily), /在 09\/18 点/)
})

test('定时：下一次触发严格晚于 now，DAILY 命中指定小时', () => {
  const now = new Date(2026, 0, 5, 8, 30, 0, 0).getTime()
  const parsed = parseRrule('FREQ=DAILY;BYHOUR=9;BYMINUTE=0')
  const next = nextOccurrence(parsed, now, now)
  const date = new Date(next)
  assert.ok(next > now)
  assert.equal(date.getHours(), 9)
  assert.equal(date.getMinutes(), 0)
})

test('定时：停机后 due 补记 missed 次数并推进到未来', () => {
  const dir = tempDir()
  try {
    const store = new ScheduleStore(join(dir, 'schedules.json'))
    const now = Date.now()
    const entry = store.add({ rrule: 'FREQ=HOURLY;INTERVAL=1', task: '巡检', now })
    assert.ok(entry.nextAt > now)
    const fired = store.due(now + 3 * 3_600_000 + 1000)
    assert.equal(fired.length, 1)
    assert.ok(fired[0].missed >= 3)
    assert.ok(store.get(entry.id).nextAt > now + 3 * 3_600_000)

    const reloaded = new ScheduleStore(join(dir, 'schedules.json'))
    assert.ok(reloaded.get(entry.id).nextAt > now)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('记忆：重建索引 + 中英文检索 + 带出处片段', () => {
  const dir = tempDir()
  const store = new SessionStore(join(dir, 'sessions'), { fsync: false })
  try {
    const first = store.create(dir)
    first.session.append('user/message', { text: '上个月的退款政策是什么？', source: 'user' })
    first.session.append('assistant/message', {
      text: '退款需在 7 天内且不影响二次销售。',
      toolCalls: [],
    })
    first.file.close()

    const second = store.create(dir)
    second.session.append('user/message', { text: '帮我总结一下 refund 相关的问题。', source: 'user' })
    second.file.close()

    const memory = new MemoryIndex(dir, store, logger)
    const result = memory.reindex()
    assert.equal(result.sessions, 2)
    assert.ok(result.docs >= 2)

    const chinese = memory.search('退款政策')
    assert.ok(chinese.length >= 1)
    assert.match(chinese[0].snippet, /退款/)
    assert.ok(chinese[0].sessionId.startsWith('s-'))

    const english = memory.search('refund')
    assert.ok(english.length >= 1)

    const third = store.create(dir)
    third.session.append('user/message', { text: '新增：发票抬头怎么改？', source: 'user' })
    third.file.close()
    const before = memory.stats().docs
    memory.indexSession(third.session)
    assert.ok(memory.stats().docs > before)
    assert.ok(memory.search('发票').length >= 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
