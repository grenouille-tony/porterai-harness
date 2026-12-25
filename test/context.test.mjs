import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PorterAI } from '../dist/app.js'
import { TimeContext } from '../dist/core/context.js'
import { getRequestDetail } from '../dist/core/requests.js'
import { project } from '../dist/core/projection.js'
import { createScriptedAdapter } from '../dist/llm/mock.js'
import { makeConfig } from './helpers.mjs'

test('上下文：压缩后重新注入项目说明与技能目录', async () => {
  const { config, cleanup } = makeConfig()
  config.instructions = ['PORTERAI.md']
  config.skillsDirs = [join(config.workspace, 'skills')]
  config.compaction.contextWindowTokens = 300
  config.compaction.keepTail = 4
  config.compaction.reserveTokens = 0
  writeFileSync(join(config.workspace, 'PORTERAI.md'), 'PROJECT RULE\n', 'utf8')
  mkdirSync(join(config.workspace, 'skills', 'review'), { recursive: true })
  writeFileSync(
    join(config.workspace, 'skills', 'review', 'SKILL.md'),
    ['---', 'name: review', 'description: 代码审查清单', '---', '', '# 审查'].join('\n'),
    'utf8',
  )
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      {
        text: '记录计划。',
        toolCalls: [{
          id: 'c1',
          name: 'todo_write',
          args: { todos: [{ id: '1', content: '检查上下文', status: 'in_progress' }] },
        }],
      },
      { text: '完成。', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('开始')
      assert.equal(result.ended.kind, 'completed')
      assert.equal(runtime.session.events.some((event) => event.type === 'compaction/summary'), true)
      const requests = runtime.session.events.filter((event) => event.type === 'request')
      assert.ok(requests.length >= 2)
      const detail = getRequestDetail(runtime.session, requests[1].data.requestId)
      assert.ok(detail !== undefined)
      assert.ok(detail.messages.some((message) => message.source === 'runtime-context'))
      assert.ok(detail.messages.some((message) => message.source === 'instructions-context' && message.text.includes('PROJECT RULE')))
      assert.ok(detail.messages.some((message) => message.source === 'skills-context' && message.text.includes('代码审查清单')))
      const system = runtime.session.events.find((event) => event.type === 'system/message')
      assert.ok(system !== undefined)
      assert.equal(system.data.text.includes('PROJECT RULE'), false)
      const view = project(runtime.session, { cwd: config.workspace, createdAt: Date.now() })
      assert.equal(
        view.items.some(
          (item) => item.kind === 'notice' && (item.source === 'instructions-context' || item.source === 'skills-context'),
        ),
        false,
      )
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('上下文：项目说明移除后追加空快照', async () => {
  const { config, cleanup } = makeConfig()
  config.instructions = ['PORTERAI.md']
  writeFileSync(join(config.workspace, 'PORTERAI.md'), 'RULE TO REMOVE\n', 'utf8')
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      { text: 'first', toolCalls: [] },
      { text: 'second', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('first')
      unlinkSync(join(config.workspace, 'PORTERAI.md'))
      await runtime.run('second')
      const contexts = runtime.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'instructions-context',
      )
      assert.equal(contexts.length, 2)
      assert.match(contexts[0].data.text, /RULE TO REMOVE/)
      assert.match(contexts[1].data.text, /当前没有工作区说明文件/)
      assert.equal(runtime.session.events.filter((event) => event.type === 'system/message').length, 1)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('时间上下文：seed 后按距上次采样的间隔输出，不再当成第一次采样', () => {
  const timeContext = new TimeContext(1000)
  timeContext.seed(10_000)
  assert.equal(timeContext.render({ turn: 2, step: 1 }, 10_500), undefined)
  const text = timeContext.render({ turn: 2, step: 1 }, 12_500)
  assert.match(text, /Elapsed since the preceding sample: 2500ms/)
  assert.equal(text.includes('第一次采样'), false)
})

test('时间上下文：重开会话后不把已有时间采样当成第一次采样', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      { text: 'first', toolCalls: [] },
      { text: 'second', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    const id = runtime.id
    await runtime.run('first')
    await runtime.close()
    const reopened = await app.openSession(id)
    try {
      await reopened.run('second')
      const samples = reopened.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'time-context',
      )
      assert.equal(samples.length, 1)
      assert.match(samples[0].data.text, /Time sampled while preparing turn 1, step 1/)
    } finally {
      await reopened.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})
