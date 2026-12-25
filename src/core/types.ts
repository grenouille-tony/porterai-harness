/**
 * PorterAI Harness · 对话词汇表
 *
 * agent 的本质是"把模型说的话变成结构化动作"。这一层刻意与厂商解耦：
 * 循环、日志、投影、UI 都只说这套词汇，换模型只换适配器（src/llm/*）。
 *
 * 与 OpenAI 协议的关键差异（也是我们坚持自己定义词汇的理由）：
 *   1. `isError` 是工具结果的结构化字段，而不是靠文本前缀暗示；
 *   2. assistant 可以**同时**有文本与工具调用（"边说边做"）；
 *   3. 工具结果是一条独立消息，`toolCallId` 把它与调用配对。
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool'

/** 用户消息的来源。非 `user` 的来源都会在 UI 里显示成居中的系统提示。 */
export type MessageSource =
  | 'user'
  | 'runtime-context'
  | 'instructions-context'
  | 'skills-context'
  | 'time-context'
  | 'compact-checkpoint'
  | 'job-notice'
  | 'goal-round'
  | 'repeat-tool-reminder'
  | 'finalization'
  | 'system'

export interface ToolCall {
  /** 调用 id：工具结果必须带回来，模型才知道这是对哪次调用的回答 */
  id: string
  name: string
  /** 已解析成对象的参数；校验发生在工具流水线（core/pipeline.ts） */
  args: Record<string, unknown>
}

/** 视觉模型可消费的图片媒体类型。 */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** 随工具结果/消息携带的图片块（base64 原始字节，不带 data URL 前缀）。 */
export interface ImagePart {
  mediaType: ImageMediaType
  /** 图片字节的 base64 编码 */
  dataBase64: string
  /** 展示名/来源路径 */
  name?: string
  bytes?: number
  width?: number
  height?: number
}

export interface Message {
  role: Role
  text: string
  /** 消息来源；只用于内部识别与重置，不发送给模型协议 */
  source?: MessageSource
  /** 模型返回的思维链；DeepSeek 带 tools 的请求会回传为 reasoning_content */
  reasoning?: string
  toolCalls?: ToolCall[]
  /** role === 'tool' 时，指向它回应的调用 */
  toolCallId?: string
  /**
   * 工具失败时置 true。失败不是异常，而是一种要交回给模型的结果——
  * 模型看到"文件不存在"才会去列目录，看到"命令报错"才会去修。
   */
  isError?: boolean
  /** 工具结果附带的图片；由支持视觉输入的模型消费 */
  images?: ImagePart[]
}

/** 向用户提问时的选项。 */
export interface QuestionOption {
  label: string
  description?: string
}

/** ask_user_question 的一个问题；回答按 id 回显。 */
export interface QuestionItem {
  /** 同一次提问内唯一 */
  id: string
  question: string
  /** 可选短标题，例如 "确认" / "选择方案" */
  header?: string
  options?: QuestionOption[]
  /** 是否允许选多个选项；默认 false */
  multiSelect?: boolean
}

/** 用户对单个问题的回答。 */
export interface QuestionAnswer {
  id: string
  /** 选中的选项 label；跳过或纯自定义回答时为空数组 */
  selected: string[]
  /** 用户自填内容（跳过时没有） */
  custom?: string
}

/** 工具的对外声明，会被翻译成 JSON Schema 放进请求。 */
export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface TokenUsage {
  input: number
  output: number
  /** 命中厂商前缀缓存的输入 token（DeepSeek prompt_cache_hit_tokens / OpenAI cached_tokens） */
  cacheHitTokens?: number
  /** 未命中前缀缓存的输入 token；供应商未直接返回时由 input - cacheHitTokens 推导 */
  cacheMissTokens?: number
  /** 流式响应没有 usage 时由本地估算，UI 会标注 ≈ */
  estimated?: boolean
}

/** 一轮结束后工作区里发生变化的文件（仅 UI/审计，不进入模型历史）。 */
export interface WorkspaceChangedFile {
  /** 展示路径：工作区内为相对路径，工作区外为绝对路径 */
  path: string
  additions?: number
  deletions?: number
  binary?: boolean
}

/** 一轮 turn 的工作区改动摘要，写入 `workspace/changes` 事件。 */
export interface WorkspaceChangesSummary {
  turn: number
  files: WorkspaceChangedFile[]
  total: number
  truncated?: boolean
}

/** 单个文件在 turn 开始与结束之间的对比。 */
export interface WorkspaceFileDiff {
  path: string
  diff: string
  binary?: boolean
  truncated?: boolean
}
