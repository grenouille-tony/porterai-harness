import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { webSearchTool } from '../dist/tools/web-search.js'
import { createDeepSeekSearchProvider } from '../dist/web/deepseek-search.js'
import { createTavilySearchProvider } from '../dist/web/tavily-search.js'
import { makeConfig } from './helpers.mjs'

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}/v1/tools`,
  }
}

async function requestBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

test('web_search：请求真实搜索端点、合并查询并按 URL 去重', async () => {
  const requests = []
  const { server, baseUrl } = await listen(async (req, res) => {
    const body = JSON.parse(await requestBody(req))
    requests.push({ method: req.method, url: req.url, headers: req.headers, body })
    const results = body.query === 'alpha'
      ? [
          { title: 'A', url: 'https://example.com/a', snippet: 'a snippet', summary: 'A summary', date: '2026-01-01' },
          { title: 'B', url: 'https://example.com/b', snippet: 'b snippet' },
        ]
      : [
          { title: 'B again', url: 'https://example.com/b', snippet: 'b snippet' },
          { title: 'C', url: 'https://example.com/c', snippet: 'c snippet' },
        ]
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results }))
  })
  const previousKey = process.env.PORTERAI_TEST_SEARCH_KEY
  process.env.PORTERAI_TEST_SEARCH_KEY = 'search-secret'
  try {
    const { config } = makeConfig()
    config.web.search = {
      ...config.web.search,
      baseUrl,
      apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
      count: 4,
      maxQueries: 3,
      timeoutMs: 2_000,
      summaryMaxChars: 50,
    }
    const controller = new AbortController()
    const output = await webSearchTool.execute({ queries: ['alpha', 'beta', 'alpha'] }, {
      config,
      signal: controller.signal,
      latestUserQuestion: 'Find alpha and beta',
    })
    const result = typeof output === 'string' ? output : output.content

    assert.equal(requests.length, 2)
    for (const request of requests) {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/v1/tools/search')
      assert.equal(request.headers.authorization, 'Bearer search-secret')
      assert.equal(request.body.count, 4)
      assert.equal(request.body.need_content, false)
      assert.equal(request.body.ori_question, 'Find alpha and beta')
    }
    assert.deepEqual(requests.map((request) => request.body.query), ['alpha', 'beta'])
    assert.match(result, /外部不可信数据/)
    assert.match(result, /\[A\]\(<https:\/\/example\.com\/a>\)/)
    assert.match(result, /\[C\]\(<https:\/\/example\.com\/c>\)/)
    assert.equal(result.includes('https://example.com/b'), true)
    assert.equal(result.split('https://example.com/b').length - 1, 1)
    assert.equal(result.includes('search-secret'), false)
    assert.equal(output.metadata?.provider, 'deepseek-search-api')
    assert.deepEqual(output.metadata?.queries, ['alpha', 'beta'])
    assert.equal(output.metadata?.sources.length, 3)
  } finally {
    if (previousKey === undefined) delete process.env.PORTERAI_TEST_SEARCH_KEY
    else process.env.PORTERAI_TEST_SEARCH_KEY = previousKey
    await new Promise((resolve) => server.close(resolve))
  }
})

test('web_search：缺少搜索凭据时返回明确错误码', async () => {
  const provider = createDeepSeekSearchProvider({
    baseUrl: 'http://127.0.0.1:1/v1/tools',
    apiKey: '',
    apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
    count: 4,
    requestsPerSecond: 5,
    timeoutMs: 1_000,
  })
  await assert.rejects(
    () => provider.search({ query: 'test', maxResults: 4 }),
    (error) => error.code === 'WEB_SEARCH_CREDENTIAL_MISSING',
  )
})

test('web_search：拒绝跟随带凭据的重定向并校验响应结构', async () => {
  let requests = 0
  const { server, baseUrl } = await listen((_req, res) => {
    requests += 1
    res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' })
    res.end()
  })
  try {
    const provider = createDeepSeekSearchProvider({
      baseUrl,
      apiKey: 'search-secret',
      apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
      count: 4,
      requestsPerSecond: 5,
      timeoutMs: 1_000,
    })
    await assert.rejects(
      () => provider.search({ query: 'test', maxResults: 4 }),
      (error) => error.code === 'WEB_SEARCH_REDIRECT',
    )
    assert.equal(requests, 1)

    await new Promise((resolve) => server.close(resolve))
    const malformed = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ results: 'not-an-array' }))
    })
    try {
      const badProvider = createDeepSeekSearchProvider({
        baseUrl: malformed.baseUrl,
        apiKey: 'search-secret',
        apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
        count: 4,
        requestsPerSecond: 5,
        timeoutMs: 1_000,
      })
      await assert.rejects(
        () => badProvider.search({ query: 'test', maxResults: 4 }),
        (error) => error.code === 'WEB_SEARCH_INVALID_RESPONSE',
      )
    } finally {
      await new Promise((resolve) => malformed.server.close(resolve))
    }
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
  }
})

test('web_search：超时覆盖响应体读取', async () => {
  let requests = 0
  const { server, baseUrl } = await listen((_req, res) => {
    requests += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"results":[')
    setTimeout(() => {
      try {
        res.end(']}')
      } catch {
        // 客户端可能已因超时关闭连接。
      }
    }, 300)
  })
  try {
    const provider = createDeepSeekSearchProvider({
      baseUrl,
      apiKey: 'search-secret',
      apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
      count: 4,
      requestsPerSecond: 5,
      timeoutMs: 60,
    })
    await assert.rejects(
      () => provider.search({ query: 'slow body', maxResults: 4 }),
      (error) => error.code === 'WEB_SEARCH_TIMEOUT',
    )
    assert.equal(requests, 1)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('web_search：多 query 请求按 requestsPerSecond 限速', async () => {
  const startedAt = []
  const { server, baseUrl } = await listen((_req, res) => {
    startedAt.push(Date.now())
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [] }))
  })
  try {
    const provider = createDeepSeekSearchProvider({
      baseUrl,
      apiKey: 'search-secret',
      apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
      count: 4,
      requestsPerSecond: 1,
      timeoutMs: 5_000,
    })
    await Promise.all([
      provider.search({ query: 'one', maxResults: 4 }),
      provider.search({ query: 'two', maxResults: 4 }),
    ])
    assert.equal(startedAt.length, 2)
    assert.ok(startedAt[1] - startedAt[0] >= 900, '第二个请求应等待约 1 秒')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('web_search：发送最近用户问题作为 ori_question', async () => {
  const requests = []
  const { server, baseUrl } = await listen(async (req, res) => {
    requests.push(JSON.parse(await requestBody(req)))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [] }))
  })
  try {
    const provider = createDeepSeekSearchProvider({
      baseUrl,
      apiKey: 'search-secret',
      apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
      count: 4,
      requestsPerSecond: 5,
      timeoutMs: 1_000,
    })
    await provider.search({
      query: 'PorterAI',
      maxResults: 4,
      originalQuestion: '  最新   PorterAI   功能  ',
    })
    assert.equal(requests[0].ori_question, '最新 PorterAI 功能')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('web_search：相同查询命中短 TTL 缓存', async () => {
  let requests = 0
  const { server, baseUrl } = await listen((_req, res) => {
    requests += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      results: [{ title: 'Cached', url: 'https://example.com/cached', snippet: 'cached' }],
    }))
  })
  try {
    const provider = createDeepSeekSearchProvider({
      baseUrl,
      apiKey: 'search-secret',
      apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
      count: 4,
      requestsPerSecond: 5,
      timeoutMs: 1_000,
      cacheTtlMs: 60_000,
    })
    const first = await provider.search({ query: 'same', maxResults: 4 })
    const second = await provider.search({ query: 'same', maxResults: 4 })
    assert.equal(requests, 1)
    assert.equal(first.cached, undefined)
    assert.equal(second.cached, true)
    assert.equal(second.sources[0].url, 'https://example.com/cached')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('web_search：5xx 自动重试，429 重试耗尽后返回限流错误', async () => {
  let requests = 0
  const { server, baseUrl } = await listen(async (req, res) => {
    requests += 1
    const { query } = JSON.parse(await requestBody(req))
    const status = query === 'limited' ? 429 : requests < 3 ? 503 : 200
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [] }))
  })
  try {
    const provider = createDeepSeekSearchProvider({
      baseUrl,
      apiKey: 'search-secret',
      apiKeyEnv: 'PORTERAI_TEST_SEARCH_KEY',
      count: 4,
      requestsPerSecond: 5,
      timeoutMs: 1_000,
      maxRetries: 2,
      retryDelayMs: 10,
    })
    const recovered = await provider.search({ query: 'retry', maxResults: 4 })
    assert.equal(recovered.sources.length, 0)
    assert.equal(requests, 3)

    requests = 0
    await assert.rejects(
      () => provider.search({ query: 'limited', maxResults: 4 }),
      (error) => error.code === 'WEB_SEARCH_RATE_LIMITED',
    )
    assert.equal(requests, 3)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('web_search：Tavily provider 请求与响应映射', async () => {
  const requests = []
  const { server, baseUrl } = await listen(async (req, res) => {
    requests.push({
      url: req.url,
      headers: req.headers,
      body: JSON.parse(await requestBody(req)),
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      results: [{
        title: 'Tavily result',
        url: 'https://example.com/tavily',
        content: 'Tavily content',
        published_date: '2026-12-01',
      }],
    }))
  })
  try {
    const provider = createTavilySearchProvider({
      baseUrl: baseUrl.replace('/v1/tools', ''),
      apiKey: 'tavily-secret',
      apiKeyEnv: 'TAVILY_API_KEY',
      count: 6,
      requestsPerSecond: 5,
      timeoutMs: 1_000,
    })
    const result = await provider.search({ query: 'tavily', maxResults: 4 })
    assert.equal(requests[0].url, '/search')
    assert.equal(requests[0].headers.authorization, 'Bearer tavily-secret')
    assert.equal(requests[0].body.max_results, 4)
    assert.equal(requests[0].body.include_answer, false)
    assert.equal(result.sources[0].snippet, 'Tavily content')
    assert.equal(result.sources[0].publishedAt, '2026-12-01')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
