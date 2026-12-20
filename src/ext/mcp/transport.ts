/**
 * PorterAI Harness · MCP 传输层
 *
 * MCP 的本质是 **JSON-RPC 2.0 over 某个传输**。把传输抽出来，收益立刻出现：
 *   - 生产用 stdio（子进程）或 HTTP（后续可加）；
 *   - 测试用**内存传输**：同一套协议代码、零进程、零网络。
 *
 * 这就是"能力 seam"的最小示范：换传输不改客户端，换客户端不改传输。
 */

export interface RpcError {
  code: number
  message: string
  data?: unknown
}

export interface RpcMessage {
  jsonrpc: '2.0'
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: RpcError
}

export interface Transport {
  send(message: RpcMessage): void
  onMessage(handler: (message: RpcMessage) => void): void
  onClose(handler: (reason: string) => void): void
  close(): void
}

/** 内存传输：两端各一个，send 的消息异步投递到对端。 */
export class MemoryTransport implements Transport {
  private peer?: MemoryTransport
  private handler?: (message: RpcMessage) => void
  private closeHandler?: (reason: string) => void
  private closed = false

  static pair(): [MemoryTransport, MemoryTransport] {
    const a = new MemoryTransport()
    const b = new MemoryTransport()
    a.peer = b
    b.peer = a
    return [a, b]
  }

  send(message: RpcMessage): void {
    if (this.closed) throw new Error('传输已关闭')
    const peer = this.peer
    if (peer === undefined) throw new Error('内存传输没有对端')
    queueMicrotask(() => {
      if (!peer.closed) peer.handler?.(structuredClone(message))
    })
  }

  onMessage(handler: (message: RpcMessage) => void): void {
    this.handler = handler
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.closeHandler?.('closed')
    this.peer?.notifyPeerClosed()
  }

  private notifyPeerClosed(): void {
    if (this.closed) return
    this.closed = true
    this.closeHandler?.('peer closed')
  }
}

/**
 * stdio 传输：每行一条 JSON。子进程的 stderr 单独收集（MCP server 日志走 stderr，
 * 不能混进协议流）；子进程退出时通知客户端，让挂起的请求失败而不是永远等待。
 */
export class StdioTransport implements Transport {
  private handler?: (message: RpcMessage) => void
  private closeHandler?: (reason: string) => void
  private child?: ReturnType<typeof import('node:child_process').spawn>
  private buffer = ''
  private stderr = ''
  private closed = false
  private readonly command: string
  private readonly args: readonly string[]
  private readonly env?: Record<string, string>
  private readonly cwd?: string

  constructor(
    command: string,
    args: readonly string[],
    options: { env?: Record<string, string>; cwd?: string } = {},
  ) {
    this.command = command
    this.args = args
    this.env = options.env
    this.cwd = options.cwd
  }

  async start(): Promise<void> {
    const { spawn } = await import('node:child_process')
    const child = spawn(this.command, [...this.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.cwd === undefined ? {} : { cwd: this.cwd }),
      env: { ...process.env, ...(this.env ?? {}) },
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      let index = this.buffer.indexOf('\n')
      while (index !== -1) {
        const line = this.buffer.slice(0, index).trim()
        this.buffer = this.buffer.slice(index + 1)
        if (line !== '') this.dispatch(line)
        index = this.buffer.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-4_096)
    })
    child.on('error', (error) => {
      this.handleClose(`无法启动 MCP server（${error.message}）`)
    })
    child.on('exit', (code) => {
      this.handleClose(`MCP server 退出（code=${code ?? 'null'}）${this.stderr === '' ? '' : `：${this.stderr.slice(-400)}`}`)
    })

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`启动 MCP server 超时：${this.command}`)), 10_000)
      child.once('spawn', () => {
        clearTimeout(timer)
        resolve()
      })
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(new Error(`无法启动 MCP server（${this.command}）：${error.message}`))
      })
    })
  }

  private dispatch(line: string): void {
    try {
      this.handler?.(JSON.parse(line) as RpcMessage)
    } catch {
      // 非 JSON 行忽略：协议流里混进日志是常见事故。
    }
  }

  send(message: RpcMessage): void {
    const stdin = this.child?.stdin
    if (stdin === undefined || stdin === null || this.closed) throw new Error('stdio 传输未启动或已关闭')
    stdin.write(`${JSON.stringify(message)}\n`)
  }

  onMessage(handler: (message: RpcMessage) => void): void {
    this.handler = handler
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.child?.stdin?.end()
    } catch {
      // ignore
    }
    try {
      this.child?.kill()
    } catch {
      // ignore
    }
    this.closeHandler?.('closed by client')
  }

  private handleClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.closeHandler?.(reason)
  }
}
