/**
 * PorterAI Harness · 库入口
 *
 * CLI / Web / Daemon 之外，也允许把 harness 当库嵌入（测试、IDE 插件、企业集成）。
 * 只导出稳定面：app、运行时、循环、会话、配置、安全、扩展。
 */

export { PorterAI, type CapabilityReport, type CreateSessionOptions, type PorterAIOptions } from './app.js'
export { SessionRuntime, type RunOptions, type RuntimeOptions } from './runtime.js'
export { loadConfig, type HarnessConfig, type LoadedConfig, type ConfigFile } from './core/config.js'
export { SessionLog } from './core/session.js'
export { SessionStore, SessionFile, readSessionFile, createSessionId, SESSION_FORMAT } from './core/persistence.js'
export type { SessionEvent, SessionEventType, TurnEndReason, TodoItem } from './core/events.js'
export type { ImageMediaType, ImagePart } from './core/types.js'
export { describeEvent } from './core/events.js'
export { project, type ViewModel, type ViewItem } from './core/projection.js'
export {
  projectTrajectory,
  type TrajectoryWindowOptions,
  type TrajectoryItem,
  type TrajectoryView,
} from './core/trajectory.js'
export { getRequestDetail, type RequestDetailView } from './core/requests.js'
export { runTurn, type LoopOptions, type TurnResult } from './core/loop.js'
export { ToolPipeline, TOOL_ERRORS } from './core/pipeline.js'
export { compactIfNeeded, templateSummarizer } from './core/compaction.js'
export { PromptAssembler, defaultSections, loadInstructions } from './core/prompt.js'
export { ToolRegistry } from './ext/registry.js'
export { ToolFailure } from './tools/types.js'
export { QuestionBroker, type QuestionOutcome, type QuestionOutcomeKind } from './interaction/questions.js'
export type { ToolDefinition, ToolContext, ToolOutput, ToolSpec } from './tools/types.js'
export { createWebService, type WebService } from './web/service.js'
export { createWebSearchProvider } from './web/search-provider.js'
export type { WebSearchProvider, WebSearchResult, WebSearchSource } from './web/types.js'
export type { WebFetchProvider, WebFetchResult } from './web/fetch.js'
export type { PluginModule, PluginHost } from './ext/registry.js'
export { discoverSkills } from './ext/skills.js'
export { loadPlugins } from './ext/plugins.js'
export { connectMcpServer } from './ext/mcp/bridge.js'
export { MemoryTransport, StdioTransport } from './ext/mcp/transport.js'
export { checkPath, parseSandboxMode, type SandboxMode } from './security/sandbox.js'
export { GoalStore } from './longrun/goals.js'
export { ScheduleStore, parseRrule, nextOccurrence } from './longrun/scheduler.js'
export { MemoryIndex } from './longrun/memory.js'
export { Daemon } from './longrun/daemon.js'
export { JobRegistry } from './multi/jobs.js'
export { SubagentRegistry } from './multi/subagent.js'
export { createAdapter, PROVIDERS } from './llm/registry.js'
export { createScriptedAdapter, createDynamicAdapter, createMockAdapter } from './llm/mock.js'
export { HarnessError, toHarnessError } from './core/errors.js'
export { VERSION, PRODUCT } from './core/version.js'
export { startServer, type ServerOptions, type ServerHandle } from './server/server.js'
