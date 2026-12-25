import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readImageTool, MAX_IMAGE_BYTES } from '../dist/tools/image.js'
import { Observations } from '../dist/security/observation.js'
import { TodoBoard } from '../dist/core/todo.js'
import { Logger } from '../dist/core/logger.js'
import { buildOpenAiRequestBody } from '../dist/llm/openai.js'
import { PorterAI } from '../dist/app.js'
import { createDynamicAdapter } from '../dist/llm/mock.js'
import { project } from '../dist/core/projection.js'
import { startServer } from '../dist/server/server.js'
import { makeConfig, sleep, waitFor } from './helpers.mjs'

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nAAAAABJRU5ErkJggg=='
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')

function context(cwd) {
  return {
    cwd,
    sessionId: 's-image',
    mode: 'workspace-write',
    observations: new Observations(),
    signal: new AbortController().signal,
    workspace: cwd,
    stateDir: join(cwd, '.porterai'),
    spillDir: join(cwd, '.porterai', 'spill'),
    todos: new TodoBoard(),
    logger: new Logger({ dir: '', level: 'error' }),
    config: { ignore: ['**/node_modules/**', '**/.git/**'] },
    skillNames: [],
  }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'porterai-image-'))
}

test('read_image：读取 PNG，返回图片块、尺寸与观测', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'pic.png'), PNG_BYTES)
    const ctx = context(dir)
    const output = await readImageTool.execute({ path: 'pic.png' }, ctx)
    assert.equal(typeof output, 'object')
    assert.match(output.content, /<path>pic\.png<\/path>/)
    assert.match(output.content, /image\/png image, 1x1 px, \d+ bytes/)
    assert.equal(output.images.length, 1)
    assert.equal(output.images[0].mediaType, 'image/png')
    assert.equal(output.images[0].dataBase64, PNG_BASE64)
    assert.equal(output.images[0].width, 1)
    assert.equal(output.images[0].height, 1)
    assert.equal(output.images[0].bytes, PNG_BYTES.length)
    assert.equal(output.metadata.width, 1)
    assert.equal(ctx.observations.get(join(dir, 'pic.png')).exists, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('read_image：按魔数识别（不信任扩展名）并支持 GIF 尺寸', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'renamed.bin'), PNG_BYTES)
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x00, 0x10, 0x00])
    writeFileSync(join(dir, 'mini.gif'), gif)
    const ctx = context(dir)

    const png = await readImageTool.execute({ path: 'renamed.bin' }, ctx)
    assert.equal(png.images[0].mediaType, 'image/png')
    assert.equal(png.images[0].width, 1)

    const gifOut = await readImageTool.execute({ path: 'mini.gif' }, ctx)
    assert.equal(gifOut.images[0].mediaType, 'image/gif')
    assert.equal(gifOut.images[0].width, 32)
    assert.equal(gifOut.images[0].height, 16)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('read_image：拒绝不支持的格式、缺失文件、目录与超大文件', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'note.txt'), 'not an image', 'utf8')
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'huge.png'), Buffer.alloc(MAX_IMAGE_BYTES + 1))
    const ctx = context(dir)

    await assert.rejects(
      () => readImageTool.execute({ path: 'note.txt' }, ctx),
      (error) => error.code === 'IMAGE_UNSUPPORTED_FORMAT',
    )
    await assert.rejects(
      () => readImageTool.execute({ path: 'missing.png' }, ctx),
      (error) => error.code === 'ENOENT',
    )
    await assert.rejects(
      () => readImageTool.execute({ path: 'sub' }, ctx),
      (error) => error.code === 'EISDIR',
    )
    await assert.rejects(
      () => readImageTool.execute({ path: 'huge.png' }, ctx),
      (error) => error.code === 'IMAGE_TOO_LARGE',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('read_image：OpenAI 请求把图片序列化为 tool 消息的多模态内容数组', () => {
  const message = {
    role: 'tool',
    text: '<path>pic.png</path>',
    toolCallId: 'call-1',
    isError: false,
    images: [{ mediaType: 'image/png', dataBase64: PNG_BASE64, name: 'pic.png', width: 1, height: 1 }],
  }
  const body = buildOpenAiRequestBody(
    { messages: [message], tools: [] },
    { model: 'vision-model', temperature: 0, streaming: false },
  )
  const wire = body.messages[0]
  assert.equal(wire.role, 'tool')
  assert.equal(wire.tool_call_id, 'call-1')
  assert.ok(Array.isArray(wire.content))
  assert.deepEqual(wire.content[0], { type: 'text', text: '<path>pic.png</path>' })
  assert.equal(wire.content[1].type, 'image_url')
  assert.equal(wire.content[1].image_url.url, `data:image/png;base64,${PNG_BASE64}`)

  const userBody = buildOpenAiRequestBody(
    {
      messages: [{ role: 'user', text: '', images: [{ mediaType: 'image/png', dataBase64: PNG_BASE64 }] }],
      tools: [],
    },
    { model: 'vision-model', temperature: 0, streaming: false },
  )
  assert.deepEqual(userBody.messages[0].content, [
    { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
  ])
})

test('read_image：注册为内置工具，图片进入模型请求、事件、投影与提示词', async () => {
  const { config, cleanup } = makeConfig()
  writeFileSync(join(config.workspace, 'pic.png'), PNG_BYTES)
  const requests = []
  const adapter = createDynamicAdapter('test', (request) => {
    requests.push(request)
    if (requests.length === 1) {
      return { text: '', toolCalls: [{ id: 'i1', name: 'read_image', args: { path: 'pic.png' } }] }
    }
    return { text: '看到了图片', toolCalls: [] }
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    assert.ok(app.capabilities().tools.some((tool) => tool.name === 'read_image'))
    const assembly = await app.assemblePrompt()
    assert.ok(assembly.sections.some((section) => section.name === 'tool:read_image'))

    const runtime = await app.createSession()
    try {
      const result = await runtime.run('看看 pic.png')
      assert.equal(result.ended.kind, 'completed')
      assert.equal(result.answer, '看到了图片')

      const toolMessage = requests[1].messages.find(
        (message) => message.role === 'tool' && message.toolCallId === 'i1',
      )
      assert.equal(toolMessage.images.length, 1)
      assert.equal(toolMessage.images[0].mediaType, 'image/png')

      const event = runtime.session.events.find(
        (item) => item.type === 'tool/result' && item.data.name === 'read_image',
      )
      assert.ok(event !== undefined)
      assert.equal(event.data.images.length, 1)
      assert.equal(event.data.metadata.mediaType, 'image/png')

      const view = project(runtime.session)
      const item = view.items.find((entry) => entry.kind === 'tool' && entry.name === 'read_image')
      assert.equal(item.images.length, 1)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('聊天消息：HTTP 支持图片附件并进入模型历史、投影与 Web 输入框', async () => {
  const { config, cleanup } = makeConfig()
  const requests = []
  const adapter = createDynamicAdapter('test', (request) => {
    requests.push(request)
    return { text: '收到图片', toolCalls: [] }
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const created = await (await fetch(`${base}/api/sessions`, { method: 'POST' })).json()
    const url = `${base}/api/sessions/${created.id}/messages`
    const headers = { 'content-type': 'application/json' }

    const invalid = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '', images: [{ mediaType: 'image/png', dataBase64: 'not-base64' }] }),
    })
    assert.equal(invalid.status, 400)
    const empty = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '', images: [] }),
    })
    assert.equal(empty.status, 400)

    const posted = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: '看看这张截图',
        images: [{ mediaType: 'image/png', dataBase64: PNG_BASE64, name: 'clip.png' }],
      }),
    })
    assert.equal(posted.status, 202)
    await waitFor(() => requests.length >= 1, { timeoutMs: 3000 })
    const userMessage = requests[0].messages.find(
      (message) => message.role === 'user' && message.source === 'user',
    )
    assert.equal(userMessage.images.length, 1)
    assert.equal(userMessage.images[0].mediaType, 'image/png')
    assert.equal(userMessage.images[0].name, 'clip.png')
    assert.equal(userMessage.images[0].bytes, PNG_BYTES.length)

    let view
    const started = Date.now()
    while (Date.now() - started < 5000) {
      view = await (await fetch(`${base}/api/sessions/${created.id}`)).json()
      if (view.status.state === 'ended') break
      await sleep(20)
    }
    assert.equal(view.status.state, 'ended')
    const item = view.items.find((entry) => entry.kind === 'message' && entry.role === 'user')
    assert.ok(item !== undefined)
    assert.equal(item.images.length, 1)
    const trajectory = await (await fetch(`${base}/api/sessions/${created.id}/trajectory`)).json()
    const trajectoryUser = trajectory.items.find((entry) => entry.kind === 'user')
    assert.ok(trajectoryUser !== undefined)
    assert.equal(trajectoryUser.images.length, 1)
    assert.equal(trajectoryUser.images[0].name, 'clip.png')

    // 纯图片消息（text 为空）也允许发送。
    const imageOnly = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: '',
        images: [{ mediaType: 'image/png', dataBase64: PNG_BASE64 }],
      }),
    })
    assert.equal(imageOnly.status, 202)
    await waitFor(() => requests.length >= 2, { timeoutMs: 3000 })
    const secondUser = requests[1].messages
      .filter((message) => message.role === 'user' && message.source === 'user')
      .at(-1)
    assert.equal(secondUser.text, '')
    assert.equal(secondUser.images.length, 1)
    const startedSecond = Date.now()
    while (Date.now() - startedSecond < 5000) {
      view = await (await fetch(`${base}/api/sessions/${created.id}`)).json()
      if (view.status.state === 'ended') break
      await sleep(20)
    }
    assert.equal(view.status.state, 'ended')

    const html = await (await fetch(`${base}/`)).text()
    assert.match(html, /composer-attachments/)
    const js = await (await fetch(`${base}/assets/app.js`)).text()
    assert.match(js, /handlePaste/)
  } finally {
    await server.close()
    await app.close()
    cleanup()
  }
})
