import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createOpenAiAdapter } from '../dist/llm/openai.js'

function sse(text) {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`,
    '',
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
    '',
    'data: [DONE]',
    '',
  ].join('\n')
}

test('LLM：流式中途 terminated 时清理部分输出并重试', async () => {
  let requests = 0
  const server = createServer((request, response) => {
    requests += 1
    request.resume()
    if (requests === 1) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`)
      setTimeout(() => response.destroy(), 20)
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(sse('recovered'))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    const adapter = createOpenAiAdapter({
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${address.port}`,
      model: 'test-model',
      headers: {},
      temperature: 0,
      requestTimeoutMs: 5_000,
      retries: 1,
      streaming: true,
    })
    const deltas = []
    let resets = 0
    const response = await adapter.call(
      { messages: [{ role: 'user', text: 'hi' }], tools: [] },
      {
        onTextDelta: (delta) => deltas.push(delta),
        onStreamReset: () => {
          resets += 1
        },
      },
    )
    assert.equal(requests, 2)
    assert.equal(resets, 1)
    assert.deepEqual(deltas, ['partial', 'recovered'])
    assert.equal(response.text, 'recovered')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})
