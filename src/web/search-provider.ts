import type { WebSearchConfig } from '../core/config.js'
import { createDeepSeekSearchProvider } from './deepseek-search.js'
import { createTavilySearchProvider } from './tavily-search.js'
import type { WebSearchProvider } from './types.js'

export function createWebSearchProvider(config: WebSearchConfig, apiKey: string): WebSearchProvider {
  const options = {
    baseUrl: config.baseUrl,
    apiKey,
    apiKeyEnv: config.apiKeyEnv,
    count: config.count,
    requestsPerSecond: config.requestsPerSecond,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    retryDelayMs: config.retryDelayMs,
    cacheTtlMs: config.cacheTtlMs,
  }
  return config.provider === 'tavily'
    ? createTavilySearchProvider(options)
    : createDeepSeekSearchProvider(options)
}
