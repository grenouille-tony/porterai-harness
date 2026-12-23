/**
 * DeepSeek Search API provider.
 *
 * Search runs as a direct request to the configured Search endpoint. Credentials
 * are sent in the Authorization header and redirects are never followed, so a
 * provider redirect cannot forward a search credential to another origin.
 */

import { WebSearchError, type WebSearchProvider, type WebSearchRequest, type WebSearchResult } from './types.js'

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

export interface DeepSeekSearchOptions {
  baseUrl: string
  apiKey: string
  apiKeyEnv: string
  count: number
  timeoutMs: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidResponse(message: string): WebSearchError {
  return new WebSearchError('WEB_SEARCH_INVALID_RESPONSE', `web_search: 搜索服务响应格式无效：${message}`)
}

function mapSources(payload: unknown): WebSearchResult {
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw invalidResponse('缺少 results 数组')
  }
  const sources = payload.results.map((item, index) => {
    if (!isRecord(item)) throw invalidResponse(`results[${index}] 不是对象`)
    if (typeof item.url !== 'string' || item.url.trim() === '') throw invalidResponse(`results[${index}].url 无效`)
    if (typeof item.title !== 'string') throw invalidResponse(`results[${index}].title 无效`)
    if (typeof item.snippet !== 'string') throw invalidResponse(`results[${index}].snippet 无效`)
    if (item.summary !== undefined && typeof item.summary !== 'string') {
      throw invalidResponse(`results[${index}].summary 无效`)
    }
    if (item.date !== undefined && item.date !== null && typeof item.date !== 'string') {
      throw invalidResponse(`results[${index}].date 无效`)
    }
    let parsed: URL
    try {
      parsed = new URL(item.url)
    } catch {
      throw invalidResponse(`results[${index}].url 不是合法 URL`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw invalidResponse(`results[${index}].url 只允许 http(s)`)
    }
    return {
      url: parsed.toString(),
      ...(item.title.length > 0 ? { title: item.title } : {}),
      ...(item.snippet.length > 0 ? { snippet: item.snippet } : {}),
      ...(typeof item.summary === 'string' && item.summary.length > 0 ? { summary: item.summary } : {}),
      ...(typeof item.date === 'string' && item.date.length > 0 ? { publishedAt: item.date } : {}),
    }
  })
  return { sources, truncated: false }
}

export function createDeepSeekSearchProvider(options: DeepSeekSearchOptions): WebSearchProvider {
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  const endpoint = baseUrl.endsWith('/search') ? baseUrl : `${baseUrl}/search`
  return {
    id: 'deepseek-search-api',
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      if (options.apiKey.trim() === '') {
        throw new WebSearchError(
          'WEB_SEARCH_CREDENTIAL_MISSING',
          `web_search 缺少搜索凭据：请设置 ${options.apiKeyEnv} 环境变量，或把 web.search.apiKeyEnv 指向已配置的凭据。`,
        )
      }
      if (signal?.aborted === true) {
        throw new WebSearchError('WEB_SEARCH_ABORTED', 'web_search: 搜索已取消')
      }
      const aborted = (): boolean => signal?.aborted === true

      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, options.timeoutMs)
      const forward = (): void => controller.abort()
      signal?.addEventListener('abort', forward, { once: true })

      let response: Response
      try {
        const count = Math.min(options.count, request.maxResults)
        const body: Record<string, unknown> = {
          query: request.query,
          count,
          need_content: false,
        }
        if (request.originalQuestion !== undefined && request.originalQuestion.trim() !== '') {
          body.ori_question = request.originalQuestion.replace(/\s+/g, ' ').trim().slice(0, 128)
        }
        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': 'PorterAI-Harness/0.1',
          },
          body: JSON.stringify(body),
          redirect: 'manual',
          signal: controller.signal,
        })
      } catch (error) {
        if (aborted()) throw new WebSearchError('WEB_SEARCH_ABORTED', 'web_search: 搜索已取消')
        if (timedOut) {
          throw new WebSearchError('WEB_SEARCH_TIMEOUT', `web_search: 搜索超时（${options.timeoutMs}ms）`)
        }
        throw new WebSearchError(
          'WEB_SEARCH_HTTP_ERROR',
          `web_search: 无法连接搜索服务（${endpoint}）：${error instanceof Error ? error.message : String(error)}`,
        )
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', forward)
      }

      if (response.status >= 300 && response.status < 400) {
        throw new WebSearchError('WEB_SEARCH_REDIRECT', 'web_search: 搜索服务返回重定向，已拒绝跟随以保护凭据。')
      }
      if (!response.ok) {
        throw new WebSearchError(
          'WEB_SEARCH_HTTP_ERROR',
          `web_search: 搜索服务返回 HTTP ${response.status}（${endpoint}）`,
        )
      }
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        throw new WebSearchError('WEB_SEARCH_INVALID_RESPONSE', 'web_search: 搜索服务响应过大')
      }
      let payload: unknown
      try {
        payload = JSON.parse(text)
      } catch {
        throw invalidResponse('响应不是合法 JSON')
      }
      return mapSources(payload)
    },
  }
}
