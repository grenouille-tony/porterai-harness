import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { StdioTransport } from '../dist/ext/mcp/transport.js'
import { connectMcpServer } from '../dist/ext/mcp/bridge.js'
import { ToolRegistry } from '../dist/ext/registry.js'
import { Logger } from '../dist/core/logger.js'

const logger = new Logger({ dir: '', level: 'error' })

test('MCP stdio：真实子进程完成 initialize / tools-list / tools-call', async (t) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const serverPath = join(root, 'examples', 'mcp', 'echo-server.mjs')
  const transport = new StdioTransport(process.execPath, [serverPath], { cwd: root })
  try {
    await transport.start()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/EPERM|spawn|无法启动/i.test(message)) {
      t.skip(`当前环境不允许启动子进程（${message.slice(0, 80)}）`)
      return
    }
    throw error
  }

  const registry = new ToolRegistry()
  const connection = await connectMcpServer({ registry, transport, serverName: 'echo', logger })
  try {
    assert.deepEqual(connection.tools.sort(), ['mcp__echo__echo', 'mcp__echo__now'])
    const echo = registry.get('mcp__echo__echo')
    assert.equal(await echo.tool.execute({ text: 'hello over stdio' }, {}), 'hello over stdio')
    const now = registry.get('mcp__echo__now')
    const value = await now.tool.execute({}, {})
    assert.equal(Number.isNaN(Date.parse(value)), false)
  } finally {
    connection.client.close()
  }
})
