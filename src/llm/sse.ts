/**
 * Server-Sent Events 解析（零依赖）。
 *
 * 不假设"一个 chunk 正好是一条消息"：TCP/HTTP 分片会把一行切开，所以必须缓冲到换行。
 * 同时处理 CRLF、多个 data 行、注释行（`: keep-alive`）与 `[DONE]`。
 */

export interface SseMessage {
  event?: string
  data: string
}

export async function* parseSse(
  stream: ReadableStream<Uint8Array> | null,
): AsyncGenerator<SseMessage, void, unknown> {
  if (stream === null) return
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.search(/\r?\n\r?\n/)
      while (index !== -1) {
        const raw = buffer.slice(0, index)
        buffer = buffer.slice(index).replace(/^\r?\n\r?\n/, '')
        const message = parseBlock(raw)
        if (message !== undefined) yield message
        index = buffer.search(/\r?\n\r?\n/)
      }
    }
    const tail = parseBlock(buffer)
    if (tail !== undefined) yield tail
  } finally {
    reader.releaseLock()
  }
}

function parseBlock(raw: string): SseMessage | undefined {
  let event: string | undefined
  const data: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line === '' || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  if (data.length === 0) return undefined
  return { ...(event === undefined ? {} : { event }), data: data.join('\n') }
}
