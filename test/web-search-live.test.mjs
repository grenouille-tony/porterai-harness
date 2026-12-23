import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDeepSeekSearchProvider } from '../dist/web/deepseek-search.js'

const live =
  process.env.PORTERAI_WEB_SEARCH_E2E === '1' &&
  (process.env.DEEPSEEK_API_KEY ?? '') !== ''

test(
  'web_search：真实 DeepSeek Search API smoke',
  { skip: live ? false : '设置 PORTERAI_WEB_SEARCH_E2E=1 和 DEEPSEEK_API_KEY 后启用' },
  async () => {
    const provider = createDeepSeekSearchProvider({
      baseUrl: process.env.PORTERAI_WEB_SEARCH_BASE_URL ?? 'https://api.deepseek.com/v1/tools',
      apiKey: process.env.DEEPSEEK_API_KEY ?? '',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      count: 3,
      requestsPerSecond: 1,
      timeoutMs: 30_000,
    })
    const result = await provider.search({ query: 'PorterAI Harness', maxResults: 3 })
    assert.ok(result.sources.length > 0, '应返回至少一个真实搜索结果')
    assert.ok(result.sources.every((source) => source.url.startsWith('http')))
  },
)
