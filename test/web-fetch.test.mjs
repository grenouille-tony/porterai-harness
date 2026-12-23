import { test } from 'node:test'
import assert from 'node:assert/strict'
import { webFetchTool } from '../dist/tools/web.js'

const signal = new AbortController().signal

test('web_fetch：通过注入的 web service 抓取并格式化结果', async () => {
  const output = await webFetchTool.execute({ url: 'https://example.com/page', max_chars: 1000 }, {
    signal,
    web: {
      fetch: {
        async fetch(request) {
          return {
            url: request.url,
            status: 200,
            statusText: 'OK',
            contentType: 'text/html',
            title: 'Example title',
            text: 'Hello page',
            truncated: false,
            totalBytes: 10,
          }
        },
      },
    },
  })
  assert.match(output, /URL: https:\/\/example\.com\/page/)
  assert.match(output, /标题: Example title/)
  assert.match(output, /Hello page/)
})

test('web_fetch：默认 HTTP fetch 拒绝本机地址', async () => {
  await assert.rejects(
    () => webFetchTool.execute({ url: 'http://localhost:1/' }, { signal }),
    (error) => error.code === 'WEB_BLOCKED',
  )
})
