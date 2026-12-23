/**
 * PorterAI Harness · 运行时上下文
 *
 * 系统提示词是"我是谁"，运行时上下文是"此刻是什么情况"。
 * 动态信息分成两类，都是 user-role 消息，避免污染稳定的系统提示词：
 *   - 运行事实（工作目录、沙箱/审批模式、模型、平台）：只在内容变化时追加新快照；
 *   - 时间采样（turn/step/时间戳/采样间隔）：按刷新间隔追加，默认 10 分钟一次，不每步注入。
 * 两者都只追加，不改写历史前缀；旧快照会随普通消息一起被压缩裁剪。
 */

export interface RuntimeFacts {
  workspace: string
  sandbox: string
  approval?: string
  model?: string
  platform?: string
}

export interface TimeFacts {
  turn: number
  step: number
}

const DEFAULT_TIME_REFRESH_MS = 10 * 60 * 1000

export class RuntimeContext {
  render(facts: RuntimeFacts): string {
    return [
      'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
      `工作目录：${facts.workspace}`,
      `沙箱：${facts.sandbox}`,
      ...(facts.approval === undefined ? [] : [`审批模式：${facts.approval}`]),
      ...(facts.model === undefined ? [] : [`模型：${facts.model}`]),
      ...(facts.platform === undefined ? [] : [`运行平台：${facts.platform}`]),
    ].join('\n')
  }
}

/**
 * 时间上下文。首次注入，之后距离上次注入超过 refreshIntervalMs 才再次注入；
 * 传 0 表示每次采样都注入（测试或需要严格时钟时使用）。
 */
export class TimeContext {
  private lastSampledAt?: number

  constructor(private readonly refreshIntervalMs = DEFAULT_TIME_REFRESH_MS) {}

  /** 到刷新间隔时返回一条采样文本；否则返回 undefined，不进入历史。 */
  render(facts: TimeFacts, now: number = Date.now()): string | undefined {
    if (
      this.refreshIntervalMs > 0 &&
      this.lastSampledAt !== undefined &&
      now >= this.lastSampledAt &&
      now - this.lastSampledAt < this.refreshIntervalMs
    ) {
      return undefined
    }
    const elapsed =
      this.lastSampledAt === undefined
        ? '这是本次会话的第一次采样'
        : `${Math.max(0, now - this.lastSampledAt)}ms`
    this.lastSampledAt = now
    return [
      `Time sampled while preparing turn ${facts.turn}, step ${facts.step}: ${new Date(now).toISOString()}`,
      `Elapsed since the preceding sample: ${elapsed}`,
    ].join('\n')
  }
}
