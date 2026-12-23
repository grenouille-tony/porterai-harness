import { createHttpFetchProvider, type WebFetchProvider } from './fetch.js'
import type { WebSearchProvider } from './types.js'

export interface WebService {
  readonly search?: WebSearchProvider
  readonly fetch: WebFetchProvider
}

export function createWebService(options: { search?: WebSearchProvider; fetch?: WebFetchProvider } = {}): WebService {
  return {
    ...(options.search === undefined ? {} : { search: options.search }),
    fetch: options.fetch ?? createHttpFetchProvider(),
  }
}
