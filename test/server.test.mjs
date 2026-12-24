import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PorterAI } from '../dist/app.js'
import { createMockAdapter } from '../dist/llm/mock.js'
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
