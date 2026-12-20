/**
 * PorterAI Harness · 错误模型
 *
 * 生产环境里"抛了个 Error"是不够的：调用方（模型、CLI、Web UI）需要知道
 * **这是什么类别的错、能不能重试、下一步该做什么**。所以所有可预期的失败都带一个
 * 稳定的 `code`，并且消息写成"给人看、也给模型看"的完整句子。
 *
 * 代码分类（与文档 docs/security.md 的错误码表一致）：
 *   CONFIG_*    配置错误（启动即失败）
 *   SESSION_*   会话/存储
 *   LLM_*       模型请求
 *   TOOL_*      工具执行（流水线里的错误码见 core/pipeline.ts）
 *   SANDBOX_*   安全边界
 *   MCP_*       外部工具协议
 */

export type HarnessErrorCode =
  | 'CONFIG_INVALID'
  | 'CONFIG_NOT_FOUND'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_LOCKED'
  | 'SESSION_BUSY'
  | 'SESSION_CORRUPT'
  | 'SESSION_FORMAT_UNSUPPORTED'
  | 'STATE_CORRUPT'
  | 'DAEMON_ALREADY_RUNNING'
  | 'LLM_HTTP_ERROR'
  | 'LLM_TIMEOUT'
  | 'LLM_ABORTED'
  | 'LLM_BAD_RESPONSE'
  | 'LLM_NO_API_KEY'
  | 'TOOL_FAILED'
  | 'TOOL_TIMEOUT'
  | 'TOOL_ABORTED'
  | 'APPROVAL_UNAVAILABLE'
  | 'APPROVAL_REJECTED'
  | 'SANDBOX_DENIED'
  | 'MCP_ERROR'
  | 'MCP_TIMEOUT'
  | 'SERVER_ERROR'
  | 'UNSUPPORTED'

export interface HarnessErrorOptions {
  /** 供日志/审计使用的结构化上下文（不要放密钥） */
  details?: Record<string, unknown>
  /** 是否值得重试（UI 与上层调度可据此决定） */
  retryable?: boolean
  cause?: unknown
}

export class HarnessError extends Error {
  readonly code: HarnessErrorCode
  readonly details: Record<string, unknown>
  readonly retryable: boolean

  constructor(code: HarnessErrorCode, message: string, options: HarnessErrorOptions = {}) {
    super(message)
    this.name = 'HarnessError'
    this.code = code
    this.details = options.details ?? {}
    this.retryable = options.retryable ?? false
    if (options.cause !== undefined) this.cause = options.cause
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(Object.keys(this.details).length > 0 ? { details: this.details } : {}),
    }
  }
}

/** 任意抛出物 → 统一的 HarnessError。保留原始 message，便于用户搜索。 */
export function toHarnessError(
  error: unknown,
  fallbackCode: HarnessErrorCode = 'TOOL_FAILED',
): HarnessError {
  if (error instanceof HarnessError) return error
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    return new HarnessError(fallbackCode, error.message, {
      cause: error,
      ...(code === undefined ? {} : { details: { systemCode: code } }),
    })
  }
  return new HarnessError(fallbackCode, String(error))
}

/** 把错误压成一行日志文本（不展开堆栈）。 */
export function describeError(error: unknown): string {
  if (error instanceof HarnessError) return `[${error.code}] ${error.message}`
  if (error instanceof Error) return error.message
  return String(error)
}

/** 供 CLI 显示：错误 + 可操作建议。 */
export function errorHint(error: unknown): string | undefined {
  if (!(error instanceof HarnessError)) return undefined
  switch (error.code) {
    case 'LLM_NO_API_KEY':
      return '设置 DEEPSEEK_API_KEY（或在 porterai.config.json 里改 apiKeyEnv），然后重试；离线体验可加 --mock。'
    case 'CONFIG_INVALID':
      return '运行 `porterai doctor` 查看有效配置与来源。'
    case 'SESSION_LOCKED':
      return '该会话正被另一个进程使用。关闭那个进程，或换一个会话（porterai sessions）。'
    case 'SESSION_CORRUPT':
      return '会话文件可能损坏。原文件不会被改写；可用 `porterai replay <id>` 检查可读前缀。'
    case 'APPROVAL_UNAVAILABLE':
      return '当前没有审批通道。改用 `--approve` 自动批准，或在 Web UI / 交互式终端里运行。'
    case 'SANDBOX_DENIED':
      return '换用工作目录内的路径；确实需要越界时由部署者调整 sandbox 配置。'
    default:
      return undefined
  }
}
