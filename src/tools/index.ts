/**
 * PorterAI Harness · 内置工具集合
 *
 * 装配原则：**默认最小够用**。文件、命令、网页、计划是核心；技能与记忆按配置挂载；
 * 子代理/工作流属于 multi 模块；MCP 工具由连接器动态注册。
 */

import type { ToolDefinition } from './types.js'
import { fsTools } from './fs.js'
import { runCmdTool } from './shell.js'
import { webFetchTool } from './web.js'
import { createWebSearchTool, webSearchTool } from './web-search.js'
import { todoWriteTool } from './plan.js'
import { memorySearchTool } from './memory.js'
import { skillTool } from './skill.js'

export * from './types.js'
export { fsTools, readFileTool, writeFileTool, editFileTool, listDirTool, globTool, grepTool } from './fs.js'
export { runCmdTool, runShell, resolveShell } from './shell.js'
export { webFetchTool, htmlToText, isPrivateAddress } from './web.js'
export { webSearchTool } from './web-search.js'
export { todoWriteTool } from './plan.js'
export { memorySearchTool } from './memory.js'
export { skillTool } from './skill.js'

export interface BuiltinToolOptions {
  memory: boolean
  skills: boolean
  webSearch?: { maxQueries: number }
}

export function createBuiltinTools(options: BuiltinToolOptions): ToolDefinition[] {
  const tools: ToolDefinition[] = [...fsTools, runCmdTool, webFetchTool, todoWriteTool]
  if (options.webSearch !== undefined) tools.push(createWebSearchTool(options.webSearch))
  if (options.memory) tools.push(memorySearchTool)
  if (options.skills) tools.push(skillTool)
  return tools
}
