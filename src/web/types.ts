/** Shared types for PorterAI's web search capability. */

export interface WebSearchSource {
  title?: string
  url: string
  snippet?: string
  summary?: string
  publishedAt?: string
}

export interface WebSearchRequest {
  query: string
  maxResults: number
  originalQuestion?: string
}

export interface WebSearchResult {
  sources: WebSearchSource[]
  truncated?: boolean
  cached?: boolean
}

export interface WebSearchProvider {
  readonly id: string
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

export class WebSearchError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, retryable = false) {
    super(message)
    this.name = 'WebSearchError'
    this.code = code
    this.retryable = retryable
  }
}
