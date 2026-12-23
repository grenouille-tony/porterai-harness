import { WebSearchError } from './types.js'

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export interface SearchTransportOptions {
  timeoutMs: number
  requestsPerSecond: number
  maxRetries: number
  retryDelayMs: number
}

export interface SearchTransportRequest {
  endpoint: string
  headers: Record<string, string>
  body: unknown
}

export interface SearchTransport {
  post(request: SearchTransportRequest, signal?: AbortSignal): Promise<unknown>
}

export function secureSearchEndpoint(baseUrl: string, path: string): string {
  const normalized = baseUrl.replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    throw new WebSearchError('WEB_SEARCH_INSECURE_ENDPOINT', `web_search: 搜索地址无效：${baseUrl}`)
  }
  if (
    parsed.protocol === 'http:' &&
    parsed.hostname !== '' &&
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new WebSearchError(
      'WEB_SEARCH_INSECURE_ENDPOINT',
      `web_search: 非本机搜索地址必须使用 https://（当前：${baseUrl}）`,
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebSearchError('WEB_SEARCH_INSECURE_ENDPOINT', `web_search: 搜索地址只允许 http(s)：${baseUrl}`)
  }
  return normalized.endsWith(path) ? normalized : `${normalized}${path}`
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new WebSearchError('WEB_SEARCH_ABORTED', 'web_search: 搜索已取消'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal.aborted) {
      clearTimeout(timer)
      reject(new WebSearchError('WEB_SEARCH_ABORTED', 'web_search: 搜索已取消'))
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createSearchTransport(options: SearchTransportOptions): SearchTransport {
  const requestsPerSecond = Math.max(1, options.requestsPerSecond)
  const starts: number[] = []

  async function waitForSlot(signal: AbortSignal): Promise<void> {
    for (;;) {
      if (signal.aborted) throw new WebSearchError('WEB_SEARCH_ABORTED', 'web_search: 搜索已取消')
      const now = Date.now()
      while (starts[0] !== undefined && starts[0] < now - 1000) starts.shift()
      if (starts.length < requestsPerSecond) {
        starts.push(now)
        return
      }
      const oldest = starts[0]
      if (oldest === undefined) continue
      await abortableDelay(oldest + 1001 - now, signal)
    }
  }

  async function attemptOnce(request: SearchTransportRequest, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted === true) throw new WebSearchError('WEB_SEARCH_ABORTED', 'web_search: 搜索已取消')
    const aborted = (): boolean => signal?.aborted === true
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, options.timeoutMs)
    const forward = (): void => controller.abort()
    signal?.addEventListener('abort', forward, { once: true })
    try {
      await waitForSlot(controller.signal)
      const response = await fetch(request.endpoint, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
        redirect: 'manual',
        signal: controller.signal,
      })
      if (response.status >= 300 && response.status < 400) {
        throw new WebSearchError('WEB_SEARCH_REDIRECT', 'web_search: 搜索服务返回重定向，已拒绝跟随以保护凭据。')
      }
      if (response.status === 401 || response.status === 403) {
        throw new WebSearchError('WEB_SEARCH_AUTH_ERROR', `web_search: 搜索凭据无效或无权访问（HTTP ${response.status}）`)
      }
      if (response.status === 429) {
        throw new WebSearchError(
          'WEB_SEARCH_RATE_LIMITED',
          'web_search: 搜索服务限流，请稍后重试或减少查询数量。',
          true,
        )
      }
      if (response.status >= 500) {
        throw new WebSearchError(
          'WEB_SEARCH_HTTP_ERROR',
          `web_search: 搜索服务返回 HTTP ${response.status}（${request.endpoint}）`,
          true,
        )
      }
      if (!response.ok) {
        throw new WebSearchError(
          'WEB_SEARCH_HTTP_ERROR',
          `web_search: 搜索服务返回 HTTP ${response.status}（${request.endpoint}）`,
        )
      }
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        throw new WebSearchError('WEB_SEARCH_INVALID_RESPONSE', 'web_search: 搜索服务响应过大')
      }
      try {
        return JSON.parse(text)
      } catch {
        throw new WebSearchError('WEB_SEARCH_INVALID_RESPONSE', 'web_search: 搜索服务响应不是合法 JSON')
      }
    } catch (error) {
      if (aborted()) throw new WebSearchError('WEB_SEARCH_ABORTED', 'web_search: 搜索已取消')
      if (timedOut) {
        throw new WebSearchError('WEB_SEARCH_TIMEOUT', `web_search: 搜索超时（${options.timeoutMs}ms）`)
      }
      if (error instanceof WebSearchError) throw error
      if (error instanceof Error && error.name === 'AbortError') {
        throw new WebSearchError('WEB_SEARCH_ABORTED', 'web_search: 搜索已取消')
      }
      throw new WebSearchError(
        'WEB_SEARCH_HTTP_ERROR',
        `web_search: 无法连接搜索服务（${request.endpoint}）：${error instanceof Error ? error.message : String(error)}`,
        true,
      )
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forward)
    }
  }

  return {
    async post(request: SearchTransportRequest, signal?: AbortSignal): Promise<unknown> {
      let attempt = 0
      for (;;) {
        try {
          return await attemptOnce(request, signal)
        } catch (error) {
          if (!(error instanceof WebSearchError) || !error.retryable || attempt >= options.maxRetries) throw error
          attempt += 1
          await abortableDelay(options.retryDelayMs * 2 ** (attempt - 1), signal ?? new AbortController().signal)
        }
      }
    },
  }
}
