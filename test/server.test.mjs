import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PorterAI } from '../dist/app.js'
import { createMockAdapter, createScriptedAdapter } from '../dist/llm/mock.js'
import { startServer } from '../dist/server/server.js'
import { makeConfig, sleep } from './helpers.mjs'

async function waitEnded(base, id, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const response = await fetch(`${base}/api/sessions/${id}`)
    assert.equal(response.status, 200)
    const view = await response.json()
    if (view.status.state === 'ended') return view
    await sleep(40)
  }
  throw new Error('等待会话结束超时')
}

test('server：健康检查 / 配置 / 会话 / 运行 / 投影', async () => {
  const { config, cleanup } = makeConfig()
  config.server = { host: '127.0.0.1', port: 0 }
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const health = await (await fetch(`${base}/api/health`)).json()
    assert.equal(health.ok, true)
    assert.equal(health.version, '0.1.0')

    const cfg = await (await fetch(`${base}/api/config`)).json()
    assert.equal(cfg.sandbox, 'workspace-write')
    assert.equal(cfg.provider, 'mock')

    const created = await (await fetch(`${base}/api/sessions`, { method: 'POST' })).json()
    assert.ok(created.id.startsWith('s-'))

    const posted = await fetch(`${base}/api/sessions/${created.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你好' }),
    })
    assert.equal(posted.status, 202)

    const view = await waitEnded(base, created.id)
    assert.equal(view.status.endedWith, 'completed')
    assert.ok(view.items.some((item) => item.kind === 'message' && item.role === 'assistant'))
    const trajectoryResponse = await fetch(`${base}/api/sessions/${created.id}/trajectory`)
    assert.equal(trajectoryResponse.status, 200)
    const trajectory = await trajectoryResponse.json()
    assert.ok(trajectory.items.some((item) => item.kind === 'prompt' && item.change === 'initial'))
    assert.ok(trajectory.items.some((item) => item.kind === 'assistant'))
    assert.equal(trajectory.hasMore, false)
    const latestPage = await (await fetch(`${base}/api/sessions/${created.id}/trajectory?limit=1`)).json()
    assert.equal(latestPage.items.length, 1)
    assert.equal(latestPage.hasMore, true)
    assert.equal(latestPage.nextBefore, latestPage.items[0].seq)
    const olderPage = await (
      await fetch(`${base}/api/sessions/${created.id}/trajectory?before=${latestPage.nextBefore}&limit=50`)
    ).json()
    assert.ok(olderPage.items.length > 0)
    assert.ok(olderPage.items.every((item) => item.seq < latestPage.nextBefore))
    assert.equal(olderPage.hasMore, false)
    assert.deepEqual(
      [...olderPage.items, ...latestPage.items].map((item) => item.seq).sort((a, b) => a - b),
      trajectory.items.map((item) => item.seq).sort((a, b) => a - b),
    )
    assert.equal((await fetch(`${base}/api/sessions/${created.id}/trajectory?limit=0`)).status, 400)
    assert.equal((await fetch(`${base}/api/sessions/${created.id}/trajectory?before=abc`)).status, 400)
    const requestItem = trajectory.items.find((item) => item.kind === 'request')
    assert.ok(requestItem !== undefined)
    const requestResponse = await fetch(
      `${base}/api/sessions/${created.id}/requests/${encodeURIComponent(requestItem.requestId)}`,
    )
    assert.equal(requestResponse.status, 200)
    const requestDetail = await requestResponse.json()
    assert.equal(requestDetail.requestId, requestItem.requestId)
    assert.ok(requestDetail.messages.some((message) => message.role === 'system'))
    assert.ok(requestDetail.messages.some((message) => message.role === 'user'))
    assert.equal(requestDetail.header.provider, 'mock')
    assert.equal((await fetch(`${base}/api/sessions/${created.id}/requests/missing`)).status, 404)

    const list = await (await fetch(`${base}/api/sessions`)).json()
    assert.equal(list.sessions.length, 1)
    assert.equal(list.sessions[0].id, created.id)

    const caps = await (await fetch(`${base}/api/capabilities`)).json()
    assert.ok(caps.tools.length >= 8)

    const theme = await fetch(`${base}/assets/theme.js`)
    assert.equal(theme.status, 200)
    assert.match(await theme.text(), /dataset\.theme/)

    const index = await fetch(`${base}/`)
    assert.equal(index.status, 200)
    const indexHtml = await index.text()
    assert.match(indexHtml, /theme-toggle/)
    assert.match(indexHtml, /settings-dialog/)

    const missing = await fetch(`${base}/api/sessions/s-nope`)
    assert.equal(missing.status, 404)

    const bad = await fetch(`${base}/api/sessions/${created.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '' }),
    })
    assert.equal(bad.status, 400)
  } finally {
    await server.close()
    await app.close()
    cleanup()
  }
})

test('server：token 鉴权（无 token → 401，有 token → 200）', async () => {
  const { config, cleanup } = makeConfig()
  config.server = { host: '127.0.0.1', port: 0, token: 'secret-token' }
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  const server = await startServer(app, { port: 0, token: 'secret-token', idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    assert.equal((await fetch(`${base}/api/health`)).status, 401)
    assert.equal((await fetch(`${base}/api/health?token=secret-token`)).status, 200)
    assert.equal(
      (await fetch(`${base}/api/health`, { headers: { authorization: 'Bearer secret-token' } })).status,
      200,
    )
    assert.equal((await fetch(`${base}/api/health`, { headers: { authorization: 'Bearer wrong' } })).status, 401)
    assert.equal((await fetch(`${base}/`)).status, 200)
  } finally {
    await server.close()
    await app.close()
    cleanup()
  }
})

test('server：Web 设置可保存并立即应用搜索 provider', async () => {
  const { config, cleanup } = makeConfig()
  const home = mkdtempSync(join(tmpdir(), 'porterai-home-'))
  const previousHome = process.env.PORTERAI_HOME
  const previousKey = process.env.PORTERAI_TEST_SEARCH_KEY
  process.env.PORTERAI_HOME = home
  process.env.PORTERAI_TEST_SEARCH_KEY = 'search-secret'
  config.server = { host: '127.0.0.1', port: 0 }
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const response = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        webSearch: {
          enabled: true,
          provider: 'tavily',
          baseUrl: 'https://api.tavily.com',
          apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
          count: 5,
          maxQueries: 3,
          requestsPerSecond: 2,
        },
      }),
    })
    assert.equal(response.status, 200)
    const saved = await response.json()
    assert.equal(saved.ok, true)
    const cfg = await (await fetch(`${base}/api/config`)).json()
    assert.equal(cfg.web.search.provider, 'tavily')
    assert.equal(cfg.web.search.count, 5)
    assert.equal(cfg.web.search.maxQueries, 3)
    assert.equal(cfg.webSearchReady, true)
    const caps = await (await fetch(`${base}/api/capabilities`)).json()
    assert.equal(caps.webSearch.provider, 'tavily')
    assert.equal(caps.webSearch.ready, true)
  } finally {
    await server.close()
    await app.close()
    cleanup()
    if (previousHome === undefined) delete process.env.PORTERAI_HOME
    else process.env.PORTERAI_HOME = previousHome
    if (previousKey === undefined) delete process.env.PORTERAI_TEST_SEARCH_KEY
    else process.env.PORTERAI_TEST_SEARCH_KEY = previousKey
    rmSync(home, { recursive: true, force: true })
  }
})

test('server：文件预览接口读取工作区文件并拒绝越界路径', async () => {
  const { config, cleanup } = makeConfig()
  writeFileSync(join(config.workspace, 'note.txt'), '第一行\n第二行\n')
  config.server = { host: '127.0.0.1', port: 0 }
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const response = await fetch(`${base}/api/file?path=note.txt`)
    assert.equal(response.status, 200)
    const file = await response.json()
    assert.equal(file.content, '第一行\n第二行\n')
    assert.equal(file.truncated, false)

    assert.equal((await fetch(`${base}/api/file?path=../outside.txt`)).status, 403)
    assert.equal((await fetch(`${base}/api/file?path=missing.txt`)).status, 404)
    assert.equal((await fetch(`${base}/api/file`)).status, 400)
  } finally {
    await server.close()
    await app.close()
    cleanup()
  }
})

test('server：SSE 推送 delta 与状态', async () => {
  const { config, cleanup } = makeConfig()
  config.server = { host: '127.0.0.1', port: 0 }
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  const controller = new AbortController()
  try {
    const created = await (await fetch(`${base}/api/sessions`, { method: 'POST' })).json()
    const stream = await fetch(`${base}/api/sessions/${created.id}/stream`, { signal: controller.signal })
    assert.equal(stream.headers.get('content-type').startsWith('text/event-stream'), true)
    const reader = stream.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const readUntil = async (needle, timeoutMs = 3000) => {
      const started = Date.now()
      while (Date.now() - started < timeoutMs) {
        if (buffer.includes(needle)) return true
        const { value, done } = await reader.read()
        if (done) return false
        buffer += decoder.decode(value, { stream: true })
      }
      return false
    }
    assert.equal(await readUntil('event: status'), true)
    await fetch(`${base}/api/sessions/${created.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '流式测试' }),
    })
    assert.equal(await readUntil('event: delta'), true)
    assert.equal(await readUntil('event: status'), true)
    await reader.cancel().catch(() => {})
  } finally {
    controller.abort()
    await server.close()
    await app.close()
    cleanup()
  }
})

test('server：提问路由 /api/questions 与 SSE question 事件', async () => {
  const { config, cleanup } = makeConfig()
  config.server = { host: '127.0.0.1', port: 0 }
  config.questionTimeoutMs = 5000
  const script = [
    {
      text: '先问一下。',
      toolCalls: [
        {
          id: 'q1',
          name: 'ask_user_question',
          args: {
            questions: [
              {
                id: 'mode',
                header: '选择方案',
                question: '要用哪种方式跑？',
                options: [{ label: '快' }, { label: '稳' }],
              },
            ],
          },
        },
      ],
    },
    { text: '按你的选择继续。', toolCalls: [] },
  ]
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter(script),
    skipMcp: true,
  })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  const controller = new AbortController()
  try {
    const created = await (await fetch(`${base}/api/sessions`, { method: 'POST' })).json()
    const stream = await fetch(`${base}/api/sessions/${created.id}/stream`, { signal: controller.signal })
    const reader = stream.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const readUntil = async (needle, timeoutMs = 4000) => {
      const started = Date.now()
      while (Date.now() - started < timeoutMs) {
        if (buffer.includes(needle)) return true
        const { value, done } = await reader.read()
        if (done) return false
        buffer += decoder.decode(value, { stream: true })
      }
      return false
    }
    assert.equal(await readUntil('event: status'), true)

    const posted = await fetch(`${base}/api/sessions/${created.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '看看该用哪种方式' }),
    })
    assert.equal(posted.status, 202)
    assert.equal(await readUntil('event: question'), true)

    let pending = []
    const started = Date.now()
    while (Date.now() - started < 4000) {
      pending = (await (await fetch(`${base}/api/questions`)).json()).questions
      if (pending.length > 0) break
      await sleep(20)
    }
    assert.equal(pending.length, 1)
    assert.equal(pending[0].questions[0].id, 'mode')
    assert.equal(pending[0].questions[0].options.length, 2)

    const bad = await fetch(`${base}/api/questions/${pending[0].id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answers: 'nope' }),
    })
    assert.equal(bad.status, 400)

    const answered = await fetch(`${base}/api/questions/${pending[0].id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answers: [{ id: 'mode', selected: ['快'] }] }),
    })
    assert.equal(answered.status, 200)
    assert.equal((await answered.json()).ok, true)
    assert.equal(await readUntil('event: question-settled'), true)

    const again = await fetch(`${base}/api/questions/${pending[0].id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answers: [{ id: 'mode', selected: ['快'] }] }),
    })
    assert.equal(again.status, 404)

    const view = await waitEnded(base, created.id)
    assert.equal(view.status.endedWith, 'completed')
    const events = (await (await fetch(`${base}/api/sessions/${created.id}/events`)).json()).events
    const answeredEvent = events.find((event) => event.type === 'question/answered')
    assert.equal(answeredEvent.data.outcome, 'answered')
    assert.equal(answeredEvent.data.by, 'web')
    assert.equal((await (await fetch(`${base}/api/health`)).json()).pendingQuestions, 0)
    await reader.cancel().catch(() => {})
  } finally {
    controller.abort()
    await server.close()
    await app.close()
    cleanup()
  }
})

test('server：空闲释放后可以重新打开同一会话（文件锁已释放）', async () => {
  const { config, cleanup } = makeConfig()
  config.server = { host: '127.0.0.1', port: 0 }
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  const server = await startServer(app, { port: 0, idleReleaseMs: 50 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const created = await (await fetch(`${base}/api/sessions`, { method: 'POST' })).json()
    await fetch(`${base}/api/sessions/${created.id}/close`, { method: 'POST' })
    const reopened = await fetch(`${base}/api/sessions/${created.id}`)
    assert.equal(reopened.status, 200)
  } finally {
    await server.close()
    await app.close()
    cleanup()
  }
})

test('server：浏览器在线检测（presence）与图片预览/上下文 UI 元素', async () => {
  const { config, cleanup } = makeConfig()
  config.server = { host: '127.0.0.1', port: 0 }
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    assert.equal(server.hasActiveClients(), false)
    const announce = await fetch(`${base}/api/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'tab-1' }),
    })
    assert.equal(announce.status, 200)
    assert.equal((await announce.json()).clients, 1)
    assert.equal(server.hasActiveClients(), true)
    const leave = await fetch(`${base}/api/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'tab-1', leave: true }),
    })
    assert.equal(leave.status, 200)
    assert.equal(server.hasActiveClients(), false)

    const html = await (await fetch(`${base}/`)).text()
    assert.match(html, /id="image-dialog"/)
    assert.match(html, /id="context-chip"/)
    const js = await (await fetch(`${base}/assets/app.js`)).text()
    assert.match(js, /openImagePreview/)
    assert.match(js, /startPresenceHeartbeat/)
  } finally {
    await server.close()
    await app.close()
    cleanup()
  }
})

test('server：会话重命名写入日志并更新列表/投影标题', async () => {
  const { config, cleanup } = makeConfig()
  config.server = { host: '127.0.0.1', port: 0 }
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const created = await (await fetch(`${base}/api/sessions`, { method: 'POST' })).json()
    const renameUrl = `${base}/api/sessions/${created.id}/rename`
    const headers = { 'content-type': 'application/json' }
    const renamed = await fetch(renameUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: '  我的  会话  ' }),
    })
    assert.equal(renamed.status, 200)
    assert.equal((await renamed.json()).title, '我的 会话')

    const list = await (await fetch(`${base}/api/sessions`)).json()
    assert.equal(list.sessions.find((session) => session.id === created.id).title, '我的 会话')
    const view = await (await fetch(`${base}/api/sessions/${created.id}`)).json()
    assert.equal(view.session.title, '我的 会话')
    const events = (await (await fetch(`${base}/api/sessions/${created.id}/events`)).json()).events
    assert.ok(events.some((event) => event.type === 'session/renamed'))

    const tooLong = await fetch(renameUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'x'.repeat(121) }),
    })
    assert.equal(tooLong.status, 400)
    const reset = await fetch(renameUrl, { method: 'POST', headers, body: JSON.stringify({ title: '' }) })
    assert.equal(reset.status, 200)
    assert.equal((await reset.json()).title, '（未命名会话）')

    const html = await (await fetch(`${base}/`)).text()
    assert.match(html, /id="rename-dialog"/)
    assert.match(html, /id="question-nav"/)
    const js = await (await fetch(`${base}/assets/app.js`)).text()
    assert.match(js, /createRequestButton/)
    assert.match(js, /openRenameDialog/)
    assert.match(js, /renderQuestionNav/)
    assert.match(js, /formatMessageTiming/)
    assert.match(js, /trajectory-thinking-title/)
  } finally {
    await server.close()
    await app.close()
    cleanup()
  }
})
