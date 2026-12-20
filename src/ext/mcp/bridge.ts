/**
 * PorterAI Harness · MCP 桥接
 *
 * 这是"啊哈"时刻：MCP 工具一旦注册进同一个注册表，就**自动**获得流水线的所有保障——
 * 参数校验、沙箱、审批、超时、大输出落盘。因为流水线面对的是"工具"这个抽象，
 * 不关心它来自本进程、子进程还是远端。
 */

import { createHash } from 'node:crypto'
import { HarnessError } from '../../core/errors.js'
import type { Logger } from '../../core/logger.js'
import { ToolFailure, type ToolDefinition } from '../../tools/types.js'
import type { ToolRegistry } from '../registry.js'
import { McpClient, type McpServerInfo, type McpToolDef } from './client.js'
import type { Transport } from './transport.js'

export interface ConnectMcpOptions {
  registry: ToolRegistry
  transport: Transport
  serverName: string
  logger: Logger
  requestTimeoutMs?: number
}

export interface McpConnection {
  serverName: string
  client: McpClient
  serverInfo: McpServerInfo
  /** 注册进注册表的工具名 */
  tools: string[]
  /** 远端原始工具名 */
  remoteTools: McpToolDef[]
}

/** OpenAI 函数名限制：字母数字下划线连字符，最长 64。 */
export function mcpToolName(serverName: string, toolName: string): string {
  const raw = `mcp__${sanitize(serverName)}__${sanitize(toolName)}`
  if (raw.length <= 64) return raw
  const hash = createHash('sha1').update(raw).digest('hex').slice(0, 8)
  return `${raw.slice(0, 55)}_${hash}`
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_')
}

export async function connectMcpServer(options: ConnectMcpOptions): Promise<McpConnection> {
  const client = new McpClient(options.transport, options.serverName, {
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
  })
  let info: { protocolVersion: string; serverInfo: McpServerInfo }
  let remoteTools: McpToolDef[]
  try {
    info = await client.initialize()
    remoteTools = await client.listTools()
  } catch (error) {
    client.close()
    throw new HarnessError(
      'MCP_ERROR',
      `连接 MCP server "${options.serverName}" 失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  const registered: string[] = []
  for (const remote of remoteTools) {
    const name = mcpToolName(options.serverName, remote.name)
    if (options.registry.has(name)) {
      options.logger.warn('MCP 工具重名，已跳过', { name, server: options.serverName })
      continue
    }
    const tool: ToolDefinition = {
      name,
      description: `${remote.description ?? remote.name}（来自 MCP server "${options.serverName}"；远端名：${remote.name}）`,
      parameters: remote.inputSchema ?? { type: 'object', properties: {} },
      category: 'mcp',
      async execute(args, ctx) {
        const result = await client.callTool(remote.name, args, { signal: ctx.signal })
        if (result.isError) throw new ToolFailure('MCP_TOOL_ERROR', result.text, 'McpToolError')
        return result.text
      },
    }
    options.registry.register({ tool, source: 'mcp', origin: options.serverName })
    registered.push(name)
  }

  options.logger.info('MCP server connected', {
    server: options.serverName,
    version: info.serverInfo.version,
    tools: registered.length,
  })
  return {
    serverName: options.serverName,
    client,
    serverInfo: info.serverInfo,
    tools: registered,
    remoteTools,
  }
}
