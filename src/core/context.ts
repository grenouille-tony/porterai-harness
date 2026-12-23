/**
 * PorterAI Harness · 运行时上下文
 *
 * 系统提示词是"我是谁"，运行时上下文是"此刻是什么情况"。
 * 后者每一步都会变（时间、工作目录文件数），所以：
 *   - 它是 user-role 消息，不是系统提示词（系统提示词要稳定，才能命中前缀缓存）；
 *   - 每步**追加**新快照，不改写旧消息——历史前缀一旦变化，后面的缓存全部失效；
 *     旧快照会随普通消息一起被压缩裁剪，不会无限增长。
 */

export interface RuntimeFacts {
  turn: number
  step: number
  workspace: string
  sandbox: string
  approval?: string
  model?: string
  platform?: string
  /** 工作目录里的文件数（让模型对"规模"有感知） */
  files: number
}

export class RuntimeContext {
  private lastSampledAt?: number
  private lastText?: string

  render(facts: RuntimeFacts, now: number = Date.now()): string {
    const elapsed =
      this.lastSampledAt === undefined ? '这是本次会话的第一次采样' : `${now - this.lastSampledAt}ms`
    this.lastSampledAt = now
    this.lastText = [
      `Time sampled while preparing turn ${facts.turn}, step ${facts.step}: ${new Date(now).toISOString()}`,
      `工作目录：${facts.workspace}`,
      `沙箱：${facts.sandbox}`,
      ...(facts.approval === undefined ? [] : [`审批模式：${facts.approval}`]),
      ...(facts.model === undefined ? [] : [`模型：${facts.model}`]),
      ...(facts.platform === undefined ? [] : [`运行平台：${facts.platform}`]),
      `工作目录文件数：${facts.files}`,
      `Elapsed since the preceding sample: ${elapsed}`,
      'This runtime-context snapshot supersedes earlier runtime-context snapshots.',
    ].join('\n')
    return this.lastText
  }

  previous(): string | undefined {
    return this.lastText
  }
}
